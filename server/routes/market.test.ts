import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  MARKET_STATUS_CHANNEL,
  MARKET_TICKS_CHANNEL,
  type CanonicalBar,
  type CanonicalInstrumentSpec,
  type CanonicalTick,
  type CircuitState,
  type FeedProviderId,
  type FeedStatus,
  type MarketStatusBusEvent,
  type MarketTickBusEvent,
  type ProviderFeedHealth,
} from '../../shared/marketDataTypes.js';
import type {
  LiveBarTickEvent,
  LiveQuoteTickEvent,
  LiveStreamStatusEvent,
  MarketDetailsResponse,
  MarketHeatmapResponse,
  MarketHistoryResponse,
  MarketOhlcvResponse,
  MarketStatusResponse,
  MarketSymbolsResponse,
} from '../../shared/types.js';
import { createApp } from '../app.js';
import { createCacheBus, type CacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations, type DbHandle } from '../db/client.js';
import { heatmapSnapshots } from '../db/schema.js';
import {
  type ConnectorHistoricalRequest,
  type MarketConnector,
  type ProviderCredentials,
} from '../market/connectors/types.js';
import { MarketFeedHub } from '../market/feedHub.js';
import { upsertOhlcvBars } from '../market/ohlcvStore.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { upsertUserSecret } from '../services/secretsStore.js';
import {
  HEATMAP_CACHE_KEY_PREFIX,
  clearMarketCache,
} from '../services/marketData.js';
import {
  closeAllMarketStreams,
  getActiveMarketStreamSessionCount,
} from '../services/marketStream.js';
import {
  closeAllTrackedUserMarketStreams,
  getActiveStreamCountForUser,
} from './market.js';

interface MockConnectorConfig {
  provider: FeedProviderId;
  assetClasses: Array<CanonicalInstrumentSpec['assetClass']>;
  configured: boolean;
  connected?: boolean;
  status?: FeedStatus;
  circuitState?: CircuitState;
  lastTickAt?: number | null;
  lastError?: string | null;
  reconnectAttempts?: number;
  supportedSymbols?: Set<string>;
  onFetchBars?: (req: ConnectorHistoricalRequest) => Promise<CanonicalBar[]>;
  onFetchQuote?: (symbol: string, creds?: ProviderCredentials) => Promise<CanonicalTick | null>;
  onFetchQuotes?: (symbols: readonly string[], creds?: ProviderCredentials) => Promise<CanonicalTick[]>;
  requireCredentials?: boolean;
}

class MockMarketConnector implements MarketConnector {
  readonly provider: FeedProviderId;
  readonly assetClasses: ReadonlyArray<CanonicalInstrumentSpec['assetClass']>;
  private readonly cfg: MockConnectorConfig;
  private readonly subscribed = new Set<string>();
  fetchBarsCalls = 0;
  fetchQuotesCalls = 0;
  lastReceivedCredentials: ProviderCredentials | undefined;

  constructor(cfg: MockConnectorConfig) {
    this.provider = cfg.provider;
    this.assetClasses = cfg.assetClasses;
    this.cfg = cfg;
  }

  isConfigured(overrideCredentials?: ProviderCredentials): boolean {
    if (overrideCredentials?.apiKey) return true;
    return this.cfg.configured;
  }

  supportsSymbol(symbol: string): boolean {
    if (this.cfg.supportedSymbols) {
      return this.cfg.supportedSymbols.has(symbol.toUpperCase());
    }
    return true;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  subscribe(symbols: readonly string[]): void {
    for (const s of symbols) this.subscribed.add(s.toUpperCase());
  }

  unsubscribe(symbols: readonly string[]): void {
    for (const s of symbols) this.subscribed.delete(s.toUpperCase());
  }

  getHealth(): ProviderFeedHealth {
    return {
      provider: this.provider,
      assetClasses: [...this.assetClasses],
      configured: this.cfg.configured,
      connected: this.cfg.connected ?? this.cfg.configured,
      status: this.cfg.status ?? (this.cfg.configured ? 'live' : 'unavailable'),
      circuitState: this.cfg.circuitState ?? 'closed',
      lastTickAt: this.cfg.lastTickAt ?? null,
      lastError: this.cfg.lastError ?? (this.cfg.configured ? null : 'API credentials not configured'),
      reconnectAttempts: this.cfg.reconnectAttempts ?? 0,
      subscribedSymbols: this.subscribed.size,
    };
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    this.fetchBarsCalls += 1;
    this.lastReceivedCredentials = req.credentials;
    if (this.cfg.onFetchBars) {
      return this.cfg.onFetchBars(req);
    }
    return [];
  }

  async fetchQuote(symbol: string, credentials?: ProviderCredentials): Promise<CanonicalTick | null> {
    this.fetchQuotesCalls += 1;
    this.lastReceivedCredentials = credentials;
    if (this.cfg.onFetchQuote) {
      return this.cfg.onFetchQuote(symbol, credentials);
    }
    return null;
  }

  async fetchQuotes(symbols: readonly string[], credentials?: ProviderCredentials): Promise<CanonicalTick[]> {
    this.fetchQuotesCalls += 1;
    this.lastReceivedCredentials = credentials;
    if (this.cfg.onFetchQuotes) {
      return this.cfg.onFetchQuotes(symbols, credentials);
    }
    if (this.cfg.onFetchQuote) {
      const results = await Promise.all(symbols.map((s) => this.cfg.onFetchQuote!(s, credentials)));
      return results.filter((t): t is CanonicalTick => t !== null);
    }
    return [];
  }
}

interface MarketTestHarness {
  baseUrl: string;
  dbHandle: DbHandle;
  cacheBus: CacheBus;
  hub: MarketFeedHub;
  cookie: string;
  userId: string;
  connectors: Record<FeedProviderId, MockMarketConnector>;
  close: () => Promise<void>;
}

async function startMarketHarness(
  connectorOverrides: Partial<Record<FeedProviderId, Partial<MockConnectorConfig>>> = {},
): Promise<MarketTestHarness> {
  clearMarketCache();
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });

  const defaults: Record<FeedProviderId, MockConnectorConfig> = {
    binance: {
      provider: 'binance',
      assetClasses: ['crypto'],
      configured: true,
      connected: true,
      status: 'live',
      circuitState: 'closed',
      lastTickAt: Date.now(),
      supportedSymbols: new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT']),
    },
    yahoo: {
      provider: 'yahoo',
      assetClasses: ['stocks', 'indices', 'forex', 'metals'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'closed',
      supportedSymbols: new Set<string>(),
    },
    alpaca: {
      provider: 'alpaca',
      assetClasses: ['stocks'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'closed',
      supportedSymbols: new Set(['AAPL', 'MSFT', 'NVDA', 'TSLA', 'SPY', 'QQQ']),
    },
    polygon: {
      provider: 'polygon',
      assetClasses: ['stocks', 'indices', 'forex', 'crypto'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'open',
      lastError: 'Circuit open: upstream 429 rate limited',
    },
    twelvedata: {
      provider: 'twelvedata',
      assetClasses: ['forex', 'metals', 'stocks', 'indices'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'closed',
    },
    finnhub: {
      provider: 'finnhub',
      assetClasses: ['stocks', 'forex', 'metals'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'closed',
    },
    oanda: {
      provider: 'oanda',
      assetClasses: ['forex', 'metals'],
      configured: false,
      connected: false,
      status: 'unavailable',
      circuitState: 'half_open',
      lastError: 'Awaiting credentials',
    },
  };

  const connectors = {} as Record<FeedProviderId, MockMarketConnector>;
  for (const id of Object.keys(defaults) as FeedProviderId[]) {
    connectors[id] = new MockMarketConnector({
      ...defaults[id],
      ...(connectorOverrides[id] ?? {}),
    });
  }

  const hub = new MarketFeedHub({
    db: dbHandle.db,
    cacheBus,
    connectors,
    autoSubscribeDefaults: false,
  });

  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    enableLogging: false,
    apiRateLimit: { max: 5000, windowSeconds: 60 },
    authRateLimit: { max: 200, windowSeconds: 60 },
  });
  app.locals.marketFeedHub = hub;

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Register authenticated user
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'trader@tvultra.test',
      password: 'InstitutionalPassword!99',
      displayName: 'Market Tester',
    }),
  });
  assert.equal(regRes.status, 201);
  const regJson = (await regRes.json()) as { user: { id: string } };
  const rawSetCookie =
    typeof regRes.headers.getSetCookie === 'function'
      ? regRes.headers.getSetCookie()
      : [regRes.headers.get('set-cookie') ?? ''];
  const cookie =
    rawSetCookie
      .map((h) => h.split(';')[0]?.trim() ?? '')
      .find((pair) => pair.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? '';
  assert.ok(cookie.length > 0, 'Expected authenticated session cookie');

  return {
    baseUrl,
    dbHandle,
    cacheBus,
    hub,
    cookie,
    userId: regJson.user.id,
    connectors,
    async close() {
      closeAllTrackedUserMarketStreams();
      closeAllMarketStreams();
      await hub.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await cacheBus.close();
      await dbHandle.close();
    },
  };
}

function makeDailyBars(count: number, startPrice: number, startEpochSec: number): CanonicalBar[] {
  const bars: CanonicalBar[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i += 1) {
    // Deterministic alternating real-looking returns (~2.1% daily swing)
    const pctMove = i % 2 === 0 ? 0.022 : -0.018;
    const open = Number(price.toFixed(2));
    const close = Number((price * (1 + pctMove)).toFixed(2));
    const high = Number((Math.max(open, close) * 1.008).toFixed(2));
    const low = Number((Math.min(open, close) * 0.992).toFixed(2));
    bars.push({
      time: startEpochSec + i * 86_400,
      open,
      high,
      low,
      close,
      volume: 15_000 + i * 100,
    });
    price = close;
  }
  return bars;
}

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

async function openSseReader(url: string, cookie: string): Promise<{
  abort: () => void;
  nextEvent: (predicate?: (ev: ParsedSseEvent) => boolean, timeoutMs?: number) => Promise<ParsedSseEvent>;
  events: ParsedSseEvent[];
}> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { Cookie: cookie },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/i);
  assert.ok(res.body, 'SSE response must have a readable stream body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: ParsedSseEvent[] = [];
  const waiters: Array<{
    predicate: (ev: ParsedSseEvent) => boolean;
    resolve: (ev: ParsedSseEvent) => void;
  }> = [];

  const pump = async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          let parsedData: unknown = dataLines.join('\n');
          try {
            parsedData = JSON.parse(dataLines.join('\n'));
          } catch {
            // Leave raw string if non-JSON
          }
          const ev: ParsedSseEvent = { event: eventName, data: parsedData };
          events.push(ev);

          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].predicate(ev)) {
              const [matched] = waiters.splice(i, 1);
              matched.resolve(ev);
            }
          }
        }
      }
    } catch {
      // Stream aborted cleanly on disconnect
    }
  };

  void pump();

  return {
    events,
    abort: () => {
      controller.abort();
      void reader.cancel().catch(() => undefined);
    },
    nextEvent: (predicate = () => true, timeoutMs = 4_000) => {
      const existing = events.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise<ParsedSseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event. Received: ${JSON.stringify(events)}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (ev) => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
  };
}

test('GET /api/market/status requires auth and reports explicit provider health and circuit states', async () => {
  const harness = await startMarketHarness();
  try {
    const anon = await fetch(`${harness.baseUrl}/api/market/status`);
    assert.equal(anon.status, 401);

    const res = await fetch(`${harness.baseUrl}/api/market/status`, {
      headers: { Cookie: harness.cookie },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as MarketStatusResponse;
    assert.equal(body.ok, true);
    assert.equal(body.overallStatus, 'live');
    assert.equal(typeof body.updatedAt, 'number');
    assert.equal(body.providers.length, 7);

    const binance = body.providers.find((p) => p.provider === 'binance');
    const polygon = body.providers.find((p) => p.provider === 'polygon');
    const oanda = body.providers.find((p) => p.provider === 'oanda');
    const alpaca = body.providers.find((p) => p.provider === 'alpaca');

    assert.equal(binance?.configured, true);
    assert.equal(binance?.status, 'live');
    assert.equal(binance?.circuitState, 'closed');

    assert.equal(polygon?.configured, false);
    assert.equal(polygon?.circuitState, 'open');
    assert.match(polygon?.lastError ?? '', /rate limited/i);

    assert.equal(oanda?.circuitState, 'half_open');
    assert.equal(alpaca?.configured, false);
    assert.equal(alpaca?.status, 'unavailable');
  } finally {
    await harness.close();
  }
});

test('GET /api/market/ohlcv, /history, /details, and /symbols never synthesize fake prices; serve Postgres delayed fallback or explicit unavailable; honor per-user encrypted secrets', async () => {
  const alpacaLiveBars = makeDailyBars(12, 232.5, 1_760_000_000);
  const harness = await startMarketHarness({
    alpaca: {
      configured: false,
      onFetchBars: async (req) => {
        if (req.credentials?.apiKey === 'alpaca-user-live-key') {
          return alpacaLiveBars;
        }
        return [];
      },
    },
  });

  try {
    // 1. Unconfigured AAPL with empty Postgres -> explicit unavailable & ZERO fake bars!
    const ohlcvUnavailRes = await fetch(
      `${harness.baseUrl}/api/market/ohlcv?symbol=AAPL&timeframe=1D`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(ohlcvUnavailRes.status, 200);
    const ohlcvUnavail = (await ohlcvUnavailRes.json()) as MarketOhlcvResponse;
    assert.equal(ohlcvUnavail.symbol, 'AAPL');
    assert.equal(ohlcvUnavail.feedStatus, 'unavailable');
    assert.equal(ohlcvUnavail.source, 'unavailable');
    assert.equal(ohlcvUnavail.hasLivePrice, false);
    assert.deepEqual(ohlcvUnavail.bars, []);
    assert.match(ohlcvUnavail.feedReason ?? '', /Alpaca|Polygon|Connections/i);

    const histUnavailRes = await fetch(
      `${harness.baseUrl}/api/market/history?symbol=AAPL&timeframe=1D`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(histUnavailRes.status, 200);
    const histUnavail = (await histUnavailRes.json()) as MarketHistoryResponse;
    assert.equal(histUnavail.feedStatus, 'unavailable');
    assert.equal(histUnavail.source, 'unavailable');
    assert.equal(histUnavail.totalBars, 0);
    assert.deepEqual(histUnavail.bars, []);
    assert.ok(histUnavail.feedReason);

    const detailsUnavailRes = await fetch(
      `${harness.baseUrl}/api/market/details?symbol=AAPL`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(detailsUnavailRes.status, 200);
    const detailsUnavail = (await detailsUnavailRes.json()) as MarketDetailsResponse;
    assert.equal(detailsUnavail.feedStatus, 'unavailable');
    assert.equal(detailsUnavail.hasLivePrice, false);
    assert.equal(detailsUnavail.details.last, 0);
    assert.equal(detailsUnavail.details.hasLivePrice, false);
    // D2: typed-in fundamentals are flagged as static reference values, never live data.
    assert.equal(
      (detailsUnavail.details as unknown as { fundamentalsSource?: string }).fundamentalsSource,
      'static_reference',
    );

    // D11: non-numeric before/from/to are rejected with 400.
    for (const q of ['before=abc', 'from=x', 'to=1e999x']) {
      const bad = await fetch(`${harness.baseUrl}/api/market/history?symbol=AAPL&timeframe=1D&${q}`, {
        headers: { Cookie: harness.cookie },
      });
      assert.equal(bad.status, 400, q);
    }

    // 2. Persist real historical Postgres bars for AAPL -> while feed stays unconfigured,
    //    endpoints return persisted bars explicitly labeled feedStatus='delayed' + staleSince
    const persistedBars = makeDailyBars(6, 224.0, 1_750_000_000);
    await upsertOhlcvBars('AAPL', '1D', persistedBars, 'alpaca', harness.dbHandle.db);

    const ohlcvDelayedRes = await fetch(
      `${harness.baseUrl}/api/market/ohlcv?symbol=AAPL&timeframe=1D&limit=10`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(ohlcvDelayedRes.status, 200);
    const ohlcvDelayed = (await ohlcvDelayedRes.json()) as MarketOhlcvResponse;
    assert.equal(ohlcvDelayed.feedStatus, 'delayed');
    assert.equal(ohlcvDelayed.source, 'delayed');
    assert.equal(ohlcvDelayed.feedProvider, 'alpaca');
    assert.equal(ohlcvDelayed.bars.length, 6);
    assert.equal(ohlcvDelayed.staleSince, persistedBars[persistedBars.length - 1].time * 1000);
    assert.match(ohlcvDelayed.feedReason ?? '', /Alpaca|Polygon|Connections/i);

    // Bar Replay cursor pagination (`before`) works cleanly on persisted Postgres bars
    const replayCutoff = persistedBars[4].time;
    const histReplayRes = await fetch(
      `${harness.baseUrl}/api/market/history?symbol=AAPL&timeframe=1D&before=${replayCutoff}&limit=2`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(histReplayRes.status, 200);
    const histReplay = (await histReplayRes.json()) as MarketHistoryResponse;
    assert.equal(histReplay.feedStatus, 'delayed');
    assert.equal(histReplay.bars.length, 2);
    assert.equal(histReplay.hasMoreBefore, true);
    assert.ok(histReplay.latestTime! < replayCutoff);

    // 3. Store per-user encrypted Alpaca credentials -> MarketFeedHub automatically resolves userId's keys!
    await upsertUserSecret(
      harness.userId,
      {
        providerId: 'alpaca',
        category: 'market_data',
        apiKey: 'alpaca-user-live-key',
        apiSecret: 'alpaca-user-secret',
        enabled: true,
      },
      { db: harness.dbHandle.db },
    );

    const ohlcvLiveRes = await fetch(
      `${harness.baseUrl}/api/market/ohlcv?symbol=AAPL&timeframe=1D&limit=12`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(ohlcvLiveRes.status, 200);
    const ohlcvLive = (await ohlcvLiveRes.json()) as MarketOhlcvResponse;
    assert.equal(ohlcvLive.feedStatus, 'live');
    assert.equal(ohlcvLive.source, 'live');
    assert.equal(ohlcvLive.feedProvider, 'alpaca');
    assert.equal(ohlcvLive.bars.length, 12);
    assert.equal(harness.connectors.alpaca.lastReceivedCredentials?.apiKey, 'alpaca-user-live-key');

    // 4. Unknown symbol returns 404 UNKNOWN_SYMBOL
    const badRes = await fetch(
      `${harness.baseUrl}/api/market/ohlcv?symbol=NOT_A_REAL_TICKER_999&timeframe=1D`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(badRes.status, 404);

    // 5. /symbols returns explicit unavailable status for unconfigured assets without synthetic basePrice
    const symRes = await fetch(
      `${harness.baseUrl}/api/market/symbols?assetClass=metals`,
      { headers: { Cookie: harness.cookie } },
    );
    assert.equal(symRes.status, 200);
    const symBody = (await symRes.json()) as MarketSymbolsResponse;
    assert.equal(symBody.feedStatus, 'unavailable');
    assert.ok(symBody.symbols.length > 0);
    assert.ok(symBody.symbols.every((s) => s.feedStatus === 'unavailable' && s.hasLivePrice === false && s.last === 0));
  } finally {
    await harness.close();
  }
});

test('GET /api/market/heatmap computes rolling 30d vol baselines, caches in CacheBus, persists to heatmapSnapshots, and excludes unavailable feeds from breadth and opportunities', async () => {
  const now = Date.now();
  const btcQuote: CanonicalTick = {
    symbol: 'BTCUSDT',
    price: 96_200,
    open: 91_800,
    high: 97_100,
    low: 91_400,
    prevClose: 92_000,
    change: 4_200,
    changePercent: 4.57,
    volume: 48_000,
    timestamp: now,
    receivedAt: now,
    provider: 'binance',
    feedStatus: 'live',
  };
  const ethQuote: CanonicalTick = {
    symbol: 'ETHUSDT',
    price: 3_210,
    open: 3_240,
    high: 3_260,
    low: 3_190,
    prevClose: 3_245,
    change: -35,
    changePercent: -1.08,
    volume: 390_000,
    timestamp: now,
    receivedAt: now,
    provider: 'binance',
    feedStatus: 'live',
  };

  const harness = await startMarketHarness({
    binance: {
      configured: true,
      connected: true,
      status: 'live',
      onFetchQuotes: async () => [btcQuote, ethQuote],
      onFetchQuote: async (sym) => (sym === 'BTCUSDT' ? btcQuote : sym === 'ETHUSDT' ? ethQuote : null),
      onFetchBars: async () => [],
    },
  });

  try {
    // Persist 31 daily BTCUSDT bars in Postgres so BTCUSDT gets a real rolling_30d baseline
    const btcDaily31 = makeDailyBars(31, 88_000, 1_755_000_000);
    await upsertOhlcvBars('BTCUSDT', '1D', btcDaily31, 'binance', harness.dbHandle.db);

    // 1. First call computes live heatmap, populates CacheBus, persists snapshot to Postgres
    const res1 = await fetch(`${harness.baseUrl}/api/market/heatmap?assetClass=all`, {
      headers: { Cookie: harness.cookie },
    });
    assert.equal(res1.status, 200);
    const snap1 = (await res1.json()) as MarketHeatmapResponse;

    assert.equal(snap1.ok, true);
    assert.equal(snap1.cached, false);
    assert.equal(snap1.feedStatus, 'live');
    assert.equal(snap1.source, 'live');

    const btc = snap1.instruments.find((i) => i.symbol === 'BTCUSDT');
    const eth = snap1.instruments.find((i) => i.symbol === 'ETHUSDT');
    const aapl = snap1.instruments.find((i) => i.symbol === 'AAPL');
    const xau = snap1.instruments.find((i) => i.symbol === 'XAUUSD');

    assert.ok(btc && eth && aapl && xau);
    assert.equal(btc.feedStatus, 'live');
    assert.equal(btc.hasLivePrice, true);
    assert.equal(btc.baselineSource, 'rolling_30d');
    assert.ok(btc.baselineVolPct > 0.5, `Expected positive rolling 30d vol baseline, got ${btc.baselineVolPct}`);

    assert.equal(eth.feedStatus, 'live');
    assert.equal(eth.hasLivePrice, true);
    assert.equal(eth.baselineSource, 'insufficient_history');

    // Unavailable instruments stay visible in sectors with price=0, NEVER pollute breadth or opportunities
    assert.equal(aapl.feedStatus, 'unavailable');
    assert.equal(aapl.hasLivePrice, false);
    assert.equal(aapl.price, 0);
    assert.equal(aapl.opportunityKind, null);
    assert.equal(xau.feedStatus, 'unavailable');
    assert.equal(xau.hasLivePrice, false);
    assert.equal(xau.price, 0);

    // Breadth counts ONLY the 2 live priced instruments (BTCUSDT advancing, ETHUSDT declining)
    assert.equal(snap1.breadth.liveCount, 2);
    assert.equal(snap1.breadth.unavailableCount, snap1.breadth.total - 2);
    assert.equal(snap1.breadth.advancing, 1);
    assert.equal(snap1.breadth.declining, 1);
    assert.equal(snap1.breadth.unchanged, 0);
    assert.ok(snap1.opportunities.length >= 1, 'Expected BTCUSDT breakout opportunity');
    assert.ok(
      snap1.opportunities.every((o) => o.feedStatus !== 'unavailable' && o.hasLivePrice),
      'Unavailable instruments must never appear in opportunities',
    );

    // Verify CacheBus stored `heatmap:snapshot:all`
    const cachedInBus = await harness.cacheBus.getJson<MarketHeatmapResponse>(
      `${HEATMAP_CACHE_KEY_PREFIX}all`,
    );
    assert.ok(cachedInBus, 'Expected heatmap snapshot to be cached in CacheBus');
    assert.equal(cachedInBus.instruments.length, snap1.instruments.length);

    // Verify PostgreSQL `heatmap_snapshots` persisted the snapshot + feedHealth
    const persistedRows1 = await harness.dbHandle.db.select().from(heatmapSnapshots);
    assert.equal(persistedRows1.length, 1);
    assert.equal((persistedRows1[0].payload as Record<string, unknown>).assetClass, 'all');
    assert.ok(
      Array.isArray((persistedRows1[0].feedHealth as Record<string, unknown>).providers),
      'Persisted heatmapSnapshots row should include feedHealth summary',
    );

    // 2. Second request within 5s TTL hits CacheBus without re-fetching quotes or inserting another DB row
    const callsAfterFirst = harness.connectors.binance.fetchQuotesCalls;
    const res2 = await fetch(`${harness.baseUrl}/api/market/heatmap?assetClass=all`, {
      headers: { Cookie: harness.cookie },
    });
    assert.equal(res2.status, 200);
    const snap2 = (await res2.json()) as MarketHeatmapResponse;
    assert.equal(snap2.cached, true);
    assert.equal(harness.connectors.binance.fetchQuotesCalls, callsAfterFirst);

    const persistedRows2 = await harness.dbHandle.db.select().from(heatmapSnapshots);
    assert.equal(persistedRows2.length, 1, 'Heatmap DB persistence must be throttled');

    // 3. `refresh=true` bypasses CacheBus cache and recomputes fresh snapshot
    const res3 = await fetch(`${harness.baseUrl}/api/market/heatmap?assetClass=all&refresh=true`, {
      headers: { Cookie: harness.cookie },
    });
    assert.equal(res3.status, 200);
    const snap3 = (await res3.json()) as MarketHeatmapResponse;
    assert.equal(snap3.cached, false);
  } finally {
    await harness.close();
  }
});

test('GET /api/market/stream fans out CacheBus market:ticks and market:status over SSE and cleans up on disconnect', async () => {
  const harness = await startMarketHarness();
  try {
    const sse = await openSseReader(
      `${harness.baseUrl}/api/market/stream?symbol=BTCUSDT&timeframe=1m&watchlist=ETHUSDT,AAPL`,
      harness.cookie,
    );

    // 1. Initial status frame reports real provider health
    const initialStatus = await sse.nextEvent((e) => e.event === 'status');
    const initPayload = initialStatus.data as LiveStreamStatusEvent;
    assert.equal(initPayload.feedStatus, 'live');
    assert.equal(initPayload.status, 'live');
    assert.equal(initPayload.symbol, 'BTCUSDT');
    assert.ok(Array.isArray(initPayload.providerHealth) && initPayload.providerHealth.length === 7);

    // Give async CacheBus.subscribe a microtask tick to finish attaching
    await new Promise((r) => setTimeout(r, 40));

    // 2. Publish a cross-instance live tick for active symbol BTCUSDT on CacheBus
    const t1 = 1_760_000_040_000; // aligned inside a 1m bucket
    const btcTickEvent: MarketTickBusEvent = {
      type: 'tick',
      publishedAt: t1,
      tick: {
        symbol: 'BTCUSDT',
        price: 95_420.5,
        bid: 95_420.0,
        ask: 95_421.0,
        change: 1_240.5,
        changePercent: 1.32,
        volume: 120,
        timestamp: t1,
        receivedAt: t1,
        provider: 'binance',
        feedStatus: 'live',
      },
    };
    await harness.cacheBus.publishJson(MARKET_TICKS_CHANNEL, btcTickEvent);

    const btcQuoteEv = await sse.nextEvent(
      (e) => e.event === 'quote' && (e.data as LiveQuoteTickEvent).symbol === 'BTCUSDT',
    );
    const btcQuote = btcQuoteEv.data as LiveQuoteTickEvent;
    assert.equal(btcQuote.last, 95_420.5);
    assert.equal(btcQuote.feedStatus, 'live');
    assert.equal(btcQuote.feedProvider, 'binance');
    assert.equal(btcQuote.hasLivePrice, true);

    const btcBarEv = await sse.nextEvent(
      (e) => e.event === 'bar' && (e.data as LiveBarTickEvent).symbol === 'BTCUSDT',
    );
    const btcBar = btcBarEv.data as LiveBarTickEvent;
    assert.equal(btcBar.timeframe, '1m');
    assert.equal(btcBar.bar.close, 95_420.5);
    assert.equal(btcBar.isClosed, false);

    // 3. Publish a watchlist tick for ETHUSDT -> fans out as `quote` only; unsubscribed SOLUSDT is ignored
    const ethTickEvent: MarketTickBusEvent = {
      type: 'tick',
      publishedAt: t1 + 1000,
      tick: {
        symbol: 'ETHUSDT',
        price: 3_345.25,
        timestamp: t1 + 1000,
        receivedAt: t1 + 1000,
        provider: 'binance',
        feedStatus: 'live',
      },
    };
    const solTickEvent: MarketTickBusEvent = {
      type: 'tick',
      publishedAt: t1 + 1000,
      tick: {
        symbol: 'SOLUSDT',
        price: 245.1,
        timestamp: t1 + 1000,
        receivedAt: t1 + 1000,
        provider: 'binance',
        feedStatus: 'live',
      },
    };
    await harness.cacheBus.publishJson(MARKET_TICKS_CHANNEL, solTickEvent);
    await harness.cacheBus.publishJson(MARKET_TICKS_CHANNEL, ethTickEvent);

    const ethQuoteEv = await sse.nextEvent(
      (e) => e.event === 'quote' && (e.data as LiveQuoteTickEvent).symbol === 'ETHUSDT',
    );
    assert.equal((ethQuoteEv.data as LiveQuoteTickEvent).last, 3_345.25);
    assert.ok(
      sse.events.every((e) => e.event !== 'quote' || (e.data as LiveQuoteTickEvent).symbol !== 'SOLUSDT'),
      'Unsubscribed symbols must not leak to client SSE streams',
    );

    // 4. Publish feed-status degradation on `market:status` -> fans out as explicit SSE `event: status`
    const staleSince = t1;
    const statusEv: MarketStatusBusEvent = {
      type: 'status',
      status: 'delayed',
      symbol: 'BTCUSDT',
      provider: 'binance',
      reason: 'Quote stream delayed',
      staleSince,
      updatedAt: t1 + 20_000,
    };
    await harness.cacheBus.publishJson(MARKET_STATUS_CHANNEL, statusEv);

    const delayedStatusEv = await sse.nextEvent(
      (e) => e.event === 'status' && (e.data as LiveStreamStatusEvent).feedStatus === 'delayed',
    );
    const delayedPayload = delayedStatusEv.data as LiveStreamStatusEvent;
    assert.equal(delayedPayload.status, 'delayed');
    assert.equal(delayedPayload.feedStatus, 'delayed');
    assert.equal(delayedPayload.feedReason, 'Quote stream delayed');
    assert.equal(delayedPayload.staleSince, staleSince);

    // 5. Disconnect cleans up tracked user stream + CacheBus subscriptions cleanly
    assert.equal(getActiveStreamCountForUser(harness.userId), 1);
    assert.equal(getActiveMarketStreamSessionCount(), 1);
    sse.abort();

    const deadline = Date.now() + 2_000;
    while (
      (getActiveStreamCountForUser(harness.userId) > 0 || getActiveMarketStreamSessionCount() > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(getActiveStreamCountForUser(harness.userId), 0);
    assert.equal(getActiveMarketStreamSessionCount(), 0);
  } finally {
    await harness.close();
  }
});
