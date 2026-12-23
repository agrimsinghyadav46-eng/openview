import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  type CanonicalBar,
  type CanonicalTick,
  MARKET_STATUS_CHANNEL,
  MARKET_TICKS_CHANNEL,
  type MarketStatusBusEvent,
  type MarketTickBusEvent,
  QUOTE_CACHE_PREFIX,
  STALE_DELAYED_MS,
  STALE_UNAVAILABLE_MS,
} from '../../shared/marketDataTypes.js';
import { MemoryCacheBus } from '../cache/redisBus.js';
import { closeDb, createDb, runMigrations, schema } from '../db/client.js';
import { hashPassword } from '../security/cryptoEnvelope.js';
import { upsertUserSecret } from '../services/secretsStore.js';
import {
  CANONICAL_CATALOG,
  getInstrumentSpec,
  isMarketSessionOpen,
  listInstrumentSpecs,
  normalizeSymbol,
} from './catalog.js';
import {
  CircuitBreaker,
  CircuitOpenError,
  computeBackoffMs,
} from './circuitBreaker.js';
import { BinanceConnector } from './connectors/binanceConnector.js';
import { AlpacaConnector, PolygonConnector } from './connectors/equitiesConnector.js';
import {
  FinnhubConnector,
  OandaConnector,
  TwelveDataConnector,
} from './connectors/fxMetalsConnector.js';
import {
  ConnectorUnavailableError,
  type FetchLike,
  type MarketConnector,
  UNCONFIGURED_CREDENTIALS_ERROR,
  type WebSocketLike,
  WS_READY_STATE_OPEN,
} from './connectors/types.js';
import {
  MarketFeedHub,
  resolveUserProviderCredentials,
} from './feedHub.js';
import {
  computeRolling30dRealizedVol,
  queryOhlcvBars,
  upsertOhlcvBars,
} from './ohlcvStore.js';

// ============================================================================
// Deterministic Mock WebSocket & Fetch Helpers
// ============================================================================

class MockWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0; // CONNECTING
  readonly url: string;
  readonly sentMessages: string[] = [];
  pingCount = 0;
  closed = false;
  terminated = false;
  autoRespondPong = true;

  constructor(url: string) {
    super();
    this.url = url;
  }

  simulateOpen(): void {
    this.readyState = WS_READY_STATE_OPEN;
    this.emit('open');
  }

  simulateMessage(payload: unknown): void {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.emit('message', raw);
  }

  simulateError(err: Error): void {
    this.emit('error', err);
  }

  simulateClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.closed = true;
    this.emit('close', code, reason);
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  ping(): void {
    this.pingCount += 1;
    if (this.autoRespondPong) {
      queueMicrotask(() => {
        if (!this.closed && !this.terminated) {
          this.emit('pong');
        }
      });
    }
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.closed = true;
    this.emit('close', code, reason);
  }

  terminate(): void {
    this.readyState = 3;
    this.terminated = true;
    this.closed = true;
    this.emit('close', 1006, 'terminated');
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearProviderEnvVars(): () => void {
  const keys = [
    'ALPACA_API_KEY',
    'ALPACA_API_SECRET',
    'POLYGON_API_KEY',
    'TWELVEDATA_API_KEY',
    'FINNHUB_API_KEY',
    'OANDA_API_KEY',
    'OANDA_ACCOUNT_ID',
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  };
}

// ============================================================================
// 1. Canonical Instrument Catalog & Trading Sessions
// ============================================================================

test('Canonical catalog preserves all 75+ instruments with real specs, provider mappings, and session schedules', () => {
  assert.ok(CANONICAL_CATALOG.length >= 75);

  const requiredSymbols = [
    'AAPL', 'MSFT', 'NVDA', 'TSLA', 'SPY', 'QQQ',
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT',
    'SPX', 'NDX', 'DJI', 'DXY',
    'XAUUSD', 'XAGUSD', 'XPTUSD', 'XPDUSD', 'XCUUSD', 'XALUSD', 'XAUEUR', 'XAGEUR',
    'EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF', 'AUDUSD', 'USDCAD', 'NZDUSD',
  ];

  for (const sym of requiredSymbols) {
    const spec = getInstrumentSpec(sym);
    assert.ok(spec, `Expected canonical spec for ${sym}`);
    assert.ok(spec.tickSize > 0, `Positive tickSize for ${sym}`);
    assert.ok(spec.lotSize > 0, `Positive lotSize for ${sym}`);
    assert.ok(spec.description.length > 10, `Description for ${sym}`);
    assert.ok(spec.preferredProviders.length > 0, `Preferred providers for ${sym}`);
  }

  // Exact provider symbol mappings
  assert.equal(getInstrumentSpec('BTCUSDT')?.providerSymbols.binance, 'BTCUSDT');
  assert.equal(getInstrumentSpec('AAPL')?.providerSymbols.alpaca, 'AAPL');
  assert.equal(getInstrumentSpec('AAPL')?.providerSymbols.polygon, 'AAPL');
  assert.equal(getInstrumentSpec('EURUSD')?.providerSymbols.polygon, 'C:EURUSD');
  assert.equal(getInstrumentSpec('XAUUSD')?.providerSymbols.polygon, 'C:XAUUSD');
  assert.equal(getInstrumentSpec('XAUUSD')?.providerSymbols.twelvedata, 'XAU/USD');
  assert.equal(getInstrumentSpec('EURUSD')?.providerSymbols.twelvedata, 'EUR/USD');
  assert.equal(getInstrumentSpec('XAUUSD')?.providerSymbols.finnhub, 'OANDA:XAU_USD');
  assert.equal(getInstrumentSpec('XAUUSD')?.providerSymbols.oanda, 'XAU_USD');
  assert.equal(getInstrumentSpec('EURUSD')?.providerSymbols.oanda, 'EUR_USD');

  // Symbol normalization from aliases and provider formats
  assert.equal(normalizeSymbol('BTCUSD'), 'BTCUSDT');
  assert.equal(normalizeSymbol('btc/usdt'), 'BTCUSDT');
  assert.equal(normalizeSymbol('GOLD'), 'XAUUSD');
  assert.equal(normalizeSymbol('XAU/USD'), 'XAUUSD');
  assert.equal(normalizeSymbol('OANDA:XAU_USD'), 'XAUUSD');
  assert.equal(normalizeSymbol('C:EURUSD'), 'EURUSD');
  assert.equal(normalizeSymbol('NASDAQ:AAPL'), 'AAPL');
  assert.equal(normalizeSymbol('EUR_USD'), 'EURUSD');
  assert.equal(normalizeSymbol('NONEXISTENT_XYZ'), null);

  // Listing & filtering
  const metals = listInstrumentSpecs({ assetClass: 'metals' });
  assert.equal(metals.length, 8);
  const goldSearch = listInstrumentSpecs({ q: 'gold' });
  assert.ok(goldSearch.some((s) => s.symbol === 'XAUUSD'));

  // Session open checks (UTC)
  const btc = getInstrumentSpec('BTCUSDT')!;
  const aapl = getInstrumentSpec('AAPL')!;
  const eurusd = getInstrumentSpec('EURUSD')!;

  const wedMiddayUtc = Date.UTC(2026, 11, 2, 16, 0, 0); // Wed 16:00 UTC
  const wedNightUtc = Date.UTC(2026, 11, 2, 3, 0, 0); // Wed 03:00 UTC
  const satNoonUtc = Date.UTC(2026, 11, 5, 12, 0, 0); // Sat 12:00 UTC
  const sunLateUtc = Date.UTC(2026, 11, 6, 22, 30, 0); // Sun 22:30 UTC
  const friLateUtc = Date.UTC(2026, 11, 4, 22, 30, 0); // Fri 22:30 UTC

  assert.equal(isMarketSessionOpen(btc, satNoonUtc), true);
  assert.equal(isMarketSessionOpen(aapl, wedMiddayUtc), true);
  assert.equal(isMarketSessionOpen(aapl, wedNightUtc), false);
  assert.equal(isMarketSessionOpen(aapl, satNoonUtc), false);
  assert.equal(isMarketSessionOpen(eurusd, wedNightUtc), true);
  assert.equal(isMarketSessionOpen(eurusd, satNoonUtc), false);
  assert.equal(isMarketSessionOpen(eurusd, sunLateUtc), true);
  assert.equal(isMarketSessionOpen(eurusd, friLateUtc), false);
});

// ============================================================================
// 2. Circuit Breaker State Machine & Exponential Backoff
// ============================================================================

test('CircuitBreaker transitions closed -> open -> half_open -> open -> half_open -> closed', async () => {
  let now = 1_000_000;
  const transitions: Array<[string, string]> = [];

  const cb = new CircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 10_000,
    now: () => now,
    onStateChange: (prev, next) => transitions.push([prev, next]),
  });

  assert.equal(cb.getState(), 'closed');
  assert.equal(cb.canExecute(), true);

  cb.recordFailure(new Error('timeout 1'));
  cb.recordFailure(new Error('timeout 2'));
  assert.equal(cb.getState(), 'closed');

  // 3rd failure trips breaker -> open
  cb.recordFailure(new Error('timeout 3'));
  assert.equal(cb.getState(), 'open');
  assert.equal(cb.canExecute(), false);

  await assert.rejects(
    () => cb.execute(async () => 'should-not-run'),
    (err: unknown) => err instanceof CircuitOpenError,
  );

  // Advance past cooldown -> half_open
  now += 10_000;
  assert.equal(cb.getState(), 'half_open');
  assert.equal(cb.canExecute(), true);

  // Failure during half_open immediately re-opens breaker
  cb.recordFailure(new Error('probe failed'));
  assert.equal(cb.getState(), 'open');
  assert.equal(cb.canExecute(), false);

  // Advance past cooldown again -> half_open, then probe succeeds -> closed
  now += 10_500;
  assert.equal(cb.getState(), 'half_open');
  const val = await cb.execute(async () => 'recovered');
  assert.equal(val, 'recovered');
  assert.equal(cb.getState(), 'closed');
  assert.equal(cb.getSnapshot().consecutiveFailures, 0);

  assert.deepEqual(transitions, [
    ['closed', 'open'],
    ['open', 'half_open'],
    ['half_open', 'open'],
    ['open', 'half_open'],
    ['half_open', 'closed'],
  ]);
});

test('computeBackoffMs applies exponential growth, jitter, and strict maxMs cap', () => {
  const zeroJitter = () => 0.5; // jitterFactor = 1.0 exactly
  assert.equal(computeBackoffMs(0, 1000, 30_000, 0.25, zeroJitter), 1000);
  assert.equal(computeBackoffMs(1, 1000, 30_000, 0.25, zeroJitter), 2000);
  assert.equal(computeBackoffMs(2, 1000, 30_000, 0.25, zeroJitter), 4000);
  assert.equal(computeBackoffMs(3, 1000, 30_000, 0.25, zeroJitter), 8000);
  assert.equal(computeBackoffMs(8, 1000, 30_000, 0.25, zeroJitter), 30_000);

  // Min and max jitter bounds remain within [base*(1-j), maxMs]
  const minVal = computeBackoffMs(1, 1000, 30_000, 0.25, () => 0);
  const maxVal = computeBackoffMs(1, 1000, 30_000, 0.25, () => 1);
  assert.equal(minVal, 1500);
  assert.equal(maxVal, 2500);
  assert.ok(computeBackoffMs(10, 1000, 15_000, 0.4, () => 1) <= 15_000);
});

// ============================================================================
// 3. Binance Connector: Heartbeat Watchdog, Reconnect Backoff & REST Klines
// ============================================================================

test('BinanceConnector streams public ticks with zero API key and reconnects on heartbeat pong timeout', async () => {
  const sockets: MockWebSocket[] = [];
  const ticks: CanonicalTick[] = [];
  const healthUpdates: string[] = [];

  const connector = new BinanceConnector({
    wsFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
    fetchFn: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/v3/klines')) {
        return jsonResponse([
          [1733011200000, '94000.0', '95000.0', '93500.0', '94800.0', '1250.5'],
          [1733097600000, '94800.0', '96200.0', '94500.0', '95900.0', '1410.2'],
        ]);
      }
      if (url.includes('/api/v3/ticker/24hr')) {
        return jsonResponse({
          symbol: 'BTCUSDT',
          lastPrice: '95950.25',
          bidPrice: '95949.50',
          askPrice: '95951.00',
          openPrice: '94800.00',
          highPrice: '96200.00',
          lowPrice: '94500.00',
          prevClosePrice: '94800.00',
          priceChange: '1150.25',
          priceChangePercent: '1.2133',
          volume: '28450.5',
          closeTime: 1733100000000,
        });
      }
      return jsonResponse({}, 404);
    }) as FetchLike,
    heartbeatIntervalMs: 35,
    pongTimeoutMs: 30,
    reconnectBaseMs: 25,
    reconnectMaxMs: 200,
    backoffJitterRatio: 0,
    callbacks: {
      onTick: (tick) => ticks.push(tick),
      onHealthChange: (h) => healthUpdates.push(h.status),
    },
  });

  try {
    assert.equal(connector.isConfigured(), true);
    connector.subscribe(['BTCUSDT', 'ETHUSDT']);
    await connector.start();

    assert.equal(sockets.length, 1);
    assert.ok(sockets[0].url.includes('btcusdt@ticker'));
    assert.ok(sockets[0].url.includes('ethusdt@ticker'));

    // Open socket and ingest a combined stream ticker payload
    sockets[0].simulateOpen();
    assert.equal(connector.getHealth().connected, true);
    assert.equal(connector.getHealth().status, 'live');
    assert.equal(sockets[0].sentMessages.length, 1);
    assert.ok(sockets[0].sentMessages[0].includes('"SUBSCRIBE"'));

    sockets[0].simulateMessage({
      stream: 'btcusdt@ticker',
      data: {
        e: '24hrTicker',
        E: 1733100001000,
        s: 'BTCUSDT',
        c: '96125.50',
        o: '95000.00',
        h: '96500.00',
        l: '94700.00',
        b: '96125.00',
        a: '96126.00',
        p: '1125.50',
        P: '1.1847',
        v: '31200.5',
      },
    });

    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].symbol, 'BTCUSDT');
    assert.equal(ticks[0].price, 96125.5);
    assert.equal(ticks[0].bid, 96125);
    assert.equal(ticks[0].ask, 96126);
    assert.equal(ticks[0].provider, 'binance');
    assert.equal(ticks[0].feedStatus, 'live');

    // Disable pong response on socket 0 so heartbeat watchdog triggers reconnect!
    sockets[0].autoRespondPong = false;
    await waitMs(130);

    assert.ok(sockets[0].pingCount >= 1, 'Expected heartbeat ping to be sent');
    assert.equal(sockets[0].terminated || sockets[0].closed, true);
    assert.ok(sockets.length >= 2, `Expected reconnect socket, got ${sockets.length}`);
    assert.ok(healthUpdates.includes('reconnecting'));

    // New socket opens -> reconnectAttempts resets to 0 and status returns to live
    sockets[1].simulateOpen();
    assert.equal(connector.getHealth().connected, true);
    assert.equal(connector.getHealth().status, 'live');
    assert.equal(connector.getHealth().reconnectAttempts, 0);

    // REST klines & 24hr quote
    const bars = await connector.fetchHistoricalBars({
      symbol: 'BTCUSD',
      timeframe: '1D',
      limit: 10,
    });
    assert.equal(bars.length, 2);
    assert.equal(bars[0].time, 1733011200);
    assert.equal(bars[1].close, 95900);

    const quote = await connector.fetchQuote('BTCUSDT');
    assert.ok(quote);
    assert.equal(quote.price, 95950.25);
    assert.equal(quote.provider, 'binance');
  } finally {
    await connector.stop();
  }
});

// ============================================================================
// 4. Unconfigured Equities & FX/Metals Connectors — Zero Silent Mock Fallback
// ============================================================================

test('Unconfigured equities and FX/metals connectors explicitly report unavailable and never fabricate prices', async () => {
  const restoreEnv = clearProviderEnvVars();
  let wsOpened = 0;
  let fetchCalled = 0;

  const failWs = (url: string) => {
    wsOpened += 1;
    return new MockWebSocket(url);
  };
  const failFetch: FetchLike = (async () => {
    fetchCalled += 1;
    return jsonResponse({}, 500);
  }) as FetchLike;

  try {
    const connectors: MarketConnector[] = [
      new AlpacaConnector({ wsFactory: failWs, fetchFn: failFetch }),
      new PolygonConnector({ wsFactory: failWs, fetchFn: failFetch }),
      new TwelveDataConnector({ wsFactory: failWs, fetchFn: failFetch }),
      new FinnhubConnector({ wsFactory: failWs, fetchFn: failFetch }),
      new OandaConnector({ fetchFn: failFetch }),
    ];

    for (const c of connectors) {
      assert.equal(c.isConfigured(), false, `${c.provider} should be unconfigured`);
      await c.start();
      const health = c.getHealth();
      assert.equal(health.configured, false);
      assert.equal(health.connected, false);
      assert.equal(health.status, 'unavailable');
      assert.equal(health.lastError, UNCONFIGURED_CREDENTIALS_ERROR);

      const testSym = c.assetClasses.includes('stocks') ? 'AAPL' : 'XAUUSD';
      await assert.rejects(
        () => c.fetchHistoricalBars({ symbol: testSym, timeframe: '1D', limit: 10 }),
        (err: unknown) => err instanceof ConnectorUnavailableError && err.configured === false,
      );
      await assert.rejects(
        () => c.fetchQuote(testSym),
        (err: unknown) => err instanceof ConnectorUnavailableError && err.configured === false,
      );
      await c.stop();
    }

    assert.equal(wsOpened, 0, 'Unconfigured connectors must not open external sockets');
    assert.equal(fetchCalled, 0, 'Unconfigured connectors must not make external HTTP calls');
  } finally {
    restoreEnv();
  }
});

test('Configured Equities & FX/Metals connectors parse real Alpaca, Polygon, TwelveData, Finnhub, and OANDA payloads', async () => {
  // Alpaca WS auth + trade normalization
  const alpacaSockets: MockWebSocket[] = [];
  const alpacaTicks: CanonicalTick[] = [];
  const alpaca = new AlpacaConnector({
    apiKey: 'PK_TEST',
    apiSecret: 'SK_TEST',
    wsFactory: (url) => {
      const ws = new MockWebSocket(url);
      alpacaSockets.push(ws);
      return ws;
    },
    callbacks: { onTick: (t) => alpacaTicks.push(t) },
  });
  try {
    alpaca.subscribe(['AAPL']);
    await alpaca.start();
    alpacaSockets[0].simulateOpen();
    assert.ok(alpacaSockets[0].sentMessages[0].includes('"action":"auth"'));

    alpacaSockets[0].simulateMessage([{ T: 'success', msg: 'authenticated' }]);
    assert.equal(alpaca.getHealth().connected, true);
    assert.ok(alpacaSockets[0].sentMessages[1].includes('"action":"subscribe"'));

    alpacaSockets[0].simulateMessage([
      { T: 't', S: 'AAPL', p: 231.45, s: 150, t: '2026-12-01T15:30:00Z' },
    ]);
    assert.equal(alpacaTicks.length, 1);
    assert.equal(alpacaTicks[0].symbol, 'AAPL');
    assert.equal(alpacaTicks[0].price, 231.45);
    assert.equal(alpacaTicks[0].provider, 'alpaca');
  } finally {
    await alpaca.stop();
  }

  // TwelveData FX/Metals WS & REST
  const tdTicks: CanonicalTick[] = [];
  const tdSockets: MockWebSocket[] = [];
  const twelveData = new TwelveDataConnector({
    apiKey: 'TD_KEY',
    wsFactory: (url) => {
      const ws = new MockWebSocket(url);
      tdSockets.push(ws);
      return ws;
    },
    fetchFn: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/time_series')) {
        return jsonResponse({
          status: 'ok',
          values: [
            { datetime: '2026-12-01 00:00:00', open: '2640.0', high: '2660.0', low: '2635.0', close: '2655.5', volume: '1200' },
          ],
        });
      }
      return jsonResponse({
        symbol: 'XAU/USD',
        close: '2658.25',
        open: '2640.0',
        high: '2662.0',
        low: '2638.0',
        previous_close: '2642.0',
        change: '16.25',
        percent_change: '0.6151',
        timestamp: 1796140800,
      });
    }) as FetchLike,
    callbacks: { onTick: (t) => tdTicks.push(t) },
  });
  try {
    twelveData.subscribe(['XAUUSD']);
    await twelveData.start();
    tdSockets[0].simulateOpen();
    tdSockets[0].simulateMessage({
      event: 'price',
      symbol: 'XAU/USD',
      price: 2659.1,
      bid: 2658.9,
      ask: 2659.3,
      timestamp: 1796140805,
    });
    assert.equal(tdTicks.length, 1);
    assert.equal(tdTicks[0].symbol, 'XAUUSD');
    assert.equal(tdTicks[0].price, 2659.1);
    assert.equal(tdTicks[0].provider, 'twelvedata');

    const bars = await twelveData.fetchHistoricalBars({
      symbol: 'XAUUSD',
      timeframe: '1D',
      limit: 5,
    });
    assert.equal(bars.length, 1);
    assert.equal(bars[0].close, 2655.5);
  } finally {
    await twelveData.stop();
  }

  // Finnhub 4h aggregation from 60m candles + OANDA candles
  const finnhub = new FinnhubConnector({
    apiKey: 'FH_KEY',
    fetchFn: (async () =>
      jsonResponse({
        s: 'ok',
        t: [1733011200, 1733014800, 1733018400, 1733022000],
        o: [1.05, 1.052, 1.054, 1.053],
        h: [1.055, 1.058, 1.059, 1.057],
        l: [1.049, 1.051, 1.052, 1.051],
        c: [1.052, 1.054, 1.053, 1.056],
        v: [100, 150, 200, 250],
      })) as FetchLike,
  });
  const fhBars = await finnhub.fetchHistoricalBars({
    symbol: 'EURUSD',
    timeframe: '4h',
    limit: 10,
  });
  assert.equal(fhBars.length, 1);
  assert.equal(fhBars[0].open, 1.05);
  assert.equal(fhBars[0].high, 1.059);
  assert.equal(fhBars[0].low, 1.049);
  assert.equal(fhBars[0].close, 1.056);
  assert.equal(fhBars[0].volume, 700);

  const oanda = new OandaConnector({
    apiKey: 'OANDA_KEY',
    accountId: '001-001-12345-001',
    fetchFn: (async () =>
      jsonResponse({
        candles: [
          {
            time: '2026-12-01T00:00:00.000000000Z',
            volume: 4200,
            mid: { o: '2640.10', h: '2660.50', l: '2635.20', c: '2658.40' },
          },
        ],
      })) as FetchLike,
  });
  const oandaBars = await oanda.fetchHistoricalBars({
    symbol: 'XAUUSD',
    timeframe: '1D',
    limit: 5,
  });
  assert.equal(oandaBars.length, 1);
  assert.equal(oandaBars[0].close, 2658.4);

  const polygon = new PolygonConnector({
    apiKey: 'POLY_KEY',
    fetchFn: (async () =>
      jsonResponse({
        results: [
          { t: 1733011200000, o: 228.0, h: 231.0, l: 227.5, c: 230.2, v: 32_000_000 },
        ],
      })) as FetchLike,
  });
  const polyBars = await polygon.fetchHistoricalBars({
    symbol: 'AAPL',
    timeframe: '1D',
    limit: 5,
  });
  assert.equal(polyBars.length, 1);
  assert.equal(polyBars[0].close, 230.2);
});

// ============================================================================
// 5. PostgreSQL OHLCV Store: Upsert, Bar Replay Queries & 30d Realized Vol
// ============================================================================

test('ohlcvStore performs idempotent upserts, Bar Replay cursor/range queries, and exact 30d realized volatility', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const { db } = handle;

    // < 5 bars (0 and 4 bars) -> insufficient_history, NEVER fabricated volatility
    const emptyVol = await computeRolling30dRealizedVol('BTCUSDT', db);
    assert.equal(emptyVol.source, 'insufficient_history');
    assert.equal(emptyVol.dailyVolPct, 0);
    assert.equal(emptyVol.sampleDays, 0);

    await upsertOhlcvBars(
      'ETHUSDT',
      '1D',
      [
        { time: 1_700_000_000, open: 3000, high: 3050, low: 2980, close: 3020, volume: 100 },
        { time: 1_700_086_400, open: 3020, high: 3060, low: 3000, close: 3040, volume: 110 },
        { time: 1_700_172_800, open: 3040, high: 3100, low: 3020, close: 3080, volume: 120 },
        { time: 1_700_259_200, open: 3080, high: 3090, low: 3010, close: 3030, volume: 130 },
      ],
      'binance',
      db,
    );
    const fourBarVol = await computeRolling30dRealizedVol('ETHUSDT', db);
    assert.equal(fourBarVol.source, 'insufficient_history');
    assert.equal(fourBarVol.dailyVolPct, 0);
    assert.equal(fourBarVol.sampleDays, 4);

    // Insert 40 daily bars with known alternating log returns (+2%, -1%) for analytical verification
    const startSec = 1_700_000_000;
    const bars: CanonicalBar[] = [];
    let price = 100;
    for (let i = 0; i < 40; i += 1) {
      const open = price;
      const mult = i === 0 ? 1 : i % 2 === 1 ? Math.exp(0.02) : Math.exp(-0.01);
      const close = i === 0 ? 100 : Number((price * mult).toFixed(6));
      bars.push({
        time: startSec + i * 86_400,
        open,
        high: Math.max(open, close) * 1.005,
        low: Math.min(open, close) * 0.995,
        close,
        volume: 1000 + i * 10,
      });
      price = close;
    }

    // Duplicate timestamp inside the same batch must deduplicate cleanly
    const count = await upsertOhlcvBars(
      'BTCUSD', // alias normalized to BTCUSDT
      '1D',
      [...bars, { ...bars[39], close: bars[39].close + 0.0001 }],
      'binance',
      db,
    );
    assert.equal(count, 40);

    // Re-upserting original bar updates idempotently back to exact value
    await upsertOhlcvBars('BTCUSDT', '1D', [bars[39]], 'binance', db);

    // 1. Default latest 15 bars
    const page1 = await queryOhlcvBars('BTCUSDT', '1D', { limit: 15 }, db);
    assert.equal(page1.totalBars, 15);
    assert.equal(page1.bars.length, 15);
    assert.equal(page1.hasMoreBefore, true);
    assert.equal(page1.earliestTime, bars[25].time);
    assert.equal(page1.latestTime, bars[39].time);

    // 2. Left-scroll cursor pagination using `before`
    const page2 = await queryOhlcvBars(
      'BTCUSDT',
      '1D',
      { before: page1.earliestTime!, limit: 15 },
      db,
    );
    assert.equal(page2.bars.length, 15);
    assert.equal(page2.hasMoreBefore, true);
    assert.equal(page2.earliestTime, bars[10].time);
    assert.equal(page2.latestTime, bars[24].time);

    const page3 = await queryOhlcvBars(
      'BTCUSDT',
      '1D',
      { before: page2.earliestTime!, limit: 20 },
      db,
    );
    assert.equal(page3.bars.length, 10);
    assert.equal(page3.hasMoreBefore, false);
    assert.equal(page3.earliestTime, bars[0].time);

    // 3. Bar Replay exact range query (`from` & `to`)
    const replay = await queryOhlcvBars(
      'BTCUSDT',
      '1D',
      { from: bars[10].time, to: bars[20].time },
      db,
    );
    assert.equal(replay.bars.length, 11);
    assert.equal(replay.earliestTime, bars[10].time);
    assert.equal(replay.latestTime, bars[20].time);
    assert.equal(replay.hasMoreBefore, true); // bars 0..9 exist earlier

    // 4. Rolling 30d realized volatility matches independent exact formula
    const vol = await computeRolling30dRealizedVol('BTCUSDT', db);
    assert.equal(vol.source, 'rolling_30d');
    assert.equal(vol.sampleDays, 31);

    // Compute expected sample stddev across the last 31 bars (30 returns: 15 of +0.02, 15 of -0.01)
    const last31 = bars.slice(-31);
    const rets: number[] = [];
    for (let i = 1; i < last31.length; i += 1) {
      rets.push(Math.log(last31[i].close / last31[i - 1].close));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
    const expectedDailyVolPct = Number((Math.sqrt(variance) * 100).toFixed(4));
    assert.ok(
      Math.abs(vol.dailyVolPct - expectedDailyVolPct) < 0.001,
      `Expected dailyVolPct ~ ${expectedDailyVolPct}, got ${vol.dailyVolPct}`,
    );
    assert.ok(vol.annualizedVolPct > vol.dailyVolPct * 15);
  } finally {
    await closeDb(handle);
  }
});

// ============================================================================
// 6. Full MarketFeedHub Pipeline: Pub-Sub, Stale Watchdog, Zero Mock Fallback & Per-User Secrets
// ============================================================================

test('MarketFeedHub normalizes live ticks to CacheBus, enforces stale watchdog transitions, avoids mock fallbacks, and uses per-user encrypted secrets', async () => {
  const restoreEnv = clearProviderEnvVars();
  const dbHandle = createDb({ memory: true });
  const cacheBus = new MemoryCacheBus({ sweepIntervalMs: 0 });

  // Fixed Wednesday 16:00 UTC (US equities + FX + crypto all OPEN)
  let clockMs = Date.UTC(2026, 11, 2, 16, 0, 0);
  const binanceSockets: MockWebSocket[] = [];

  const mockFetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);

    if (url.includes('data.alpaca.markets/v2/stocks/AAPL/bars')) {
      assert.equal(headers.get('APCA-API-KEY-ID'), 'USER_ALPACA_KEY');
      assert.equal(headers.get('APCA-API-SECRET-KEY'), 'USER_ALPACA_SECRET');
      const startSec = Math.floor(clockMs / 1000) - 35 * 86_400;
      const bars = Array.from({ length: 35 }, (_, idx) => {
        const base = 220 + idx * 0.5 + (idx % 2 === 0 ? 1.2 : -0.8);
        return {
          t: new Date((startSec + idx * 86_400) * 1000).toISOString(),
          o: base,
          h: base + 2,
          l: base - 1.5,
          c: base + 0.6,
          v: 40_000_000,
        };
      });
      return jsonResponse({ bars });
    }

    if (url.includes('api.binance.com/api/v3/ticker/24hr')) {
      return jsonResponse({
        symbol: 'BTCUSDT',
        lastPrice: '95200.00',
        openPrice: '94000.00',
        highPrice: '95500.00',
        lowPrice: '93800.00',
        prevClosePrice: '94000.00',
        priceChange: '1200.00',
        priceChangePercent: '1.2766',
        volume: '25000',
        closeTime: clockMs,
      });
    }

    return jsonResponse({}, 404);
  }) as FetchLike;

  const hub = new MarketFeedHub({
    db: dbHandle.db,
    cacheBus,
    wsFactory: (url) => {
      const ws = new MockWebSocket(url);
      binanceSockets.push(ws);
      return ws;
    },
    fetchFn: mockFetch,
    now: () => clockMs,
    watchdogIntervalMs: 60_000, // driven explicitly in test via evaluateStaleQuotes()
  });

  try {
    await runMigrations(dbHandle);

    const tickEvents: MarketTickBusEvent[] = [];
    const statusEvents: MarketStatusBusEvent[] = [];
    const unsubTicks = await cacheBus.subscribe(MARKET_TICKS_CHANNEL, (msg) => {
      tickEvents.push(JSON.parse(msg) as MarketTickBusEvent);
    });
    const unsubStatus = await cacheBus.subscribe(MARKET_STATUS_CHANNEL, (msg) => {
      statusEvents.push(JSON.parse(msg) as MarketStatusBusEvent);
    });

    await hub.start();
    assert.equal(binanceSockets.length, 1);
    binanceSockets[0].simulateOpen();

    // 1. Live Binance tick -> normalized -> CacheBus quote cache -> pub-sub event
    binanceSockets[0].simulateMessage({
      stream: 'btcusdt@ticker',
      data: {
        e: '24hrTicker',
        E: clockMs,
        s: 'BTCUSDT',
        c: '95420.50',
        o: '94000.00',
        h: '95800.00',
        l: '93500.00',
        b: '95420.00',
        a: '95421.00',
        p: '1420.50',
        P: '1.5112',
        v: '31000',
      },
    });
    await waitMs(15);

    const latestBtc = hub.getLatestTick('BTCUSD');
    assert.ok(latestBtc);
    assert.equal(latestBtc.symbol, 'BTCUSDT');
    assert.equal(latestBtc.price, 95420.5);
    assert.equal(latestBtc.feedStatus, 'live');
    assert.equal(latestBtc.staleSince, null);

    const cachedBtc = await cacheBus.getJson<CanonicalTick>(`${QUOTE_CACHE_PREFIX}BTCUSDT`);
    assert.ok(cachedBtc);
    assert.equal(cachedBtc.price, 95420.5);
    assert.ok(tickEvents.some((e) => e.tick.symbol === 'BTCUSDT' && e.tick.price === 95420.5));

    const summaryLive = hub.getFeedStatusSummary();
    assert.equal(summaryLive.overallStatus, 'live');
    assert.equal(summaryLive.liveSymbolsCount, 1);
    const alpacaHealth = summaryLive.providers.find((p) => p.provider === 'alpaca');
    assert.equal(alpacaHealth?.configured, false);
    assert.equal(alpacaHealth?.status, 'unavailable');

    // 2. Stale-quote watchdog: live -> delayed (> 15s) -> unavailable (> 120s) -> live recovery
    const t0 = clockMs;
    clockMs = t0 + STALE_DELAYED_MS + 1_000;
    const delayedTransitions = await hub.evaluateStaleQuotes(clockMs);
    assert.equal(delayedTransitions.length, 1);
    assert.equal(delayedTransitions[0].symbol, 'BTCUSDT');
    assert.equal(delayedTransitions[0].prevStatus, 'live');
    assert.equal(delayedTransitions[0].nextStatus, 'delayed');
    assert.equal(delayedTransitions[0].staleSince, t0);
    assert.equal(hub.getLatestTick('BTCUSDT')?.feedStatus, 'delayed');
    assert.ok(
      statusEvents.some((e) => e.symbol === 'BTCUSDT' && e.status === 'delayed' && e.staleSince === t0),
    );

    clockMs = t0 + STALE_UNAVAILABLE_MS + 1_000;
    const unavailTransitions = await hub.evaluateStaleQuotes(clockMs);
    assert.equal(unavailTransitions.length, 1);
    assert.equal(unavailTransitions[0].nextStatus, 'unavailable');
    assert.equal(hub.getLatestTick('BTCUSDT')?.feedStatus, 'unavailable');
    assert.ok(
      statusEvents.some((e) => e.symbol === 'BTCUSDT' && e.status === 'unavailable'),
    );

    // Fresh tick recovers back to live
    clockMs += 2_000;
    await hub.ingestTick({
      symbol: 'BTCUSDT',
      price: 95600,
      timestamp: clockMs,
      receivedAt: clockMs,
      provider: 'binance',
      feedStatus: 'live',
    });
    assert.equal(hub.getLatestTick('BTCUSDT')?.feedStatus, 'live');
    assert.equal(hub.getLatestTick('BTCUSDT')?.staleSince, null);

    // 3. Zero silent mock fallback for unconfigured equities & FX/metals
    const unconfiguredQuotes = await hub.fetchQuotesSnapshot(['AAPL', 'XAUUSD', 'EURUSD']);
    for (const sym of ['AAPL', 'XAUUSD', 'EURUSD']) {
      assert.equal(unconfiguredQuotes[sym].feedStatus, 'unavailable');
      assert.equal(unconfiguredQuotes[sym].price, null);
      assert.equal(unconfiguredQuotes[sym].hasLivePrice, false);
      assert.ok(unconfiguredQuotes[sym].feedReason?.match(/yahoo|Connections/i));
    }

    const unconfiguredBars = await hub.fetchHistoricalBars('AAPL', '1D', { limit: 30 });
    assert.equal(unconfiguredBars.feedStatus, 'unavailable');
    assert.deepEqual(unconfiguredBars.bars, []);
    assert.equal(unconfiguredBars.provider, null);
    assert.ok(unconfiguredBars.feedReason?.match(/yahoo|Alpaca/i));

    // 4. Per-user encrypted Alpaca credentials -> fetches live AAPL bars -> persists to Postgres -> computes real 30d vol
    const pwHash = await hashPassword('QuantDesk#2026');
    const [user] = await dbHandle.db
      .insert(schema.users)
      .values({
        email: 'desk@tvultra.io',
        displayName: 'Desk Lead',
        passwordHash: pwHash,
      })
      .returning();

    await upsertUserSecret(
      user.id,
      {
        providerId: 'alpaca',
        category: 'market_data',
        apiKey: 'USER_ALPACA_KEY',
        apiSecret: 'USER_ALPACA_SECRET',
        enabled: true,
      },
      { db: dbHandle.db },
    );

    const resolvedCreds = await resolveUserProviderCredentials(user.id, dbHandle.db);
    assert.equal(resolvedCreds.alpaca?.apiKey, 'USER_ALPACA_KEY');
    assert.equal(resolvedCreds.alpaca?.apiSecret, 'USER_ALPACA_SECRET');

    const aaplVol = await hub.ensureRolling30dVolBaseline('AAPL', user.id);
    assert.equal(aaplVol.source, 'rolling_30d');
    assert.equal(aaplVol.sampleDays, 31);
    assert.ok(aaplVol.dailyVolPct > 0);

    // 5. After bars are persisted in Postgres, calling WITHOUT credentials serves persisted bars explicitly marked `delayed`
    const persistedFallback = await hub.fetchHistoricalBars('AAPL', '1D', { limit: 20 });
    assert.equal(persistedFallback.feedStatus, 'delayed');
    assert.equal(persistedFallback.fromPersistedStore, true);
    assert.equal(persistedFallback.bars.length, 20);
    assert.equal(persistedFallback.hasMoreBefore, true);
    assert.ok(persistedFallback.staleSince !== null);
    assert.equal(persistedFallback.provider, 'alpaca');

    // 6. Session-closed quote stays `delayed` (not falsely `unavailable`) on weekend
    const satClock = Date.UTC(2026, 11, 5, 12, 0, 0); // Saturday noon UTC
    await hub.ingestTick({
      symbol: 'AAPL',
      price: 235.5,
      timestamp: satClock - 300_000,
      receivedAt: satClock - 300_000,
      provider: 'alpaca',
      feedStatus: 'live',
    });
    const satTransitions = await hub.evaluateStaleQuotes(satClock);
    const aaplSat = satTransitions.find((t) => t.symbol === 'AAPL');
    assert.equal(aaplSat?.nextStatus, 'delayed');
    assert.equal(aaplSat?.reason, 'Market session closed');

    await unsubTicks();
    await unsubStatus();
  } finally {
    await hub.stop();
    await cacheBus.close();
    await closeDb(dbHandle);
    restoreEnv();
  }
});

test('BinanceConnector falls back to data-api.binance.vision on HTTP 451 and MarketFeedHub fails over across configured providers', async () => {
  const restoreEnv = clearProviderEnvVars();
  const dbHandle = createDb({ memory: true });
  const cacheBus = new MemoryCacheBus({ sweepIntervalMs: 0 });
  const requestedUrls: string[] = [];

  const fetchFn: FetchLike = (async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);

    // Simulate geo-restricted HTTP 451 on primary api.binance.com -> succeeds on data-api.binance.vision
    if (url.startsWith('https://api.binance.com/api/v3/ticker/24hr')) {
      return jsonResponse({ msg: 'restricted' }, 451);
    }
    if (url.startsWith('https://data-api.binance.vision/api/v3/ticker/24hr')) {
      return jsonResponse({
        symbol: 'ETHUSDT',
        lastPrice: '3425.75',
        openPrice: '3350.00',
        highPrice: '3450.00',
        lowPrice: '3320.00',
        prevClosePrice: '3350.00',
        priceChange: '75.75',
        priceChangePercent: '2.2612',
        volume: '145000',
        closeTime: Date.now(),
      });
    }

    // Primary equity provider (Alpaca) fails with HTTP 503 -> failover to Polygon succeeds
    if (url.includes('data.alpaca.markets')) {
      return jsonResponse({ message: 'service unavailable' }, 503);
    }
    if (url.includes('api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers/MSFT')) {
      return jsonResponse({
        ticker: {
          lastTrade: { p: 432.15, t: Date.now() },
          prevDay: { c: 428.0 },
          day: { o: 429.0, h: 434.0, l: 427.5, c: 432.15, v: 18_500_000 },
        },
      });
    }
    return jsonResponse({}, 404);
  }) as FetchLike;

  const hub = new MarketFeedHub({
    db: dbHandle.db,
    cacheBus,
    fetchFn,
    autoSubscribeDefaults: false,
  });

  try {
    await runMigrations(dbHandle);

    // 1. Binance HTTP 451 transparent mirror fallback
    const ethSnap = await hub.fetchQuotesSnapshot(['ETHUSDT']);
    assert.equal(ethSnap.ETHUSDT.feedStatus, 'live');
    assert.equal(ethSnap.ETHUSDT.price, 3425.75);
    assert.equal(ethSnap.ETHUSDT.provider, 'binance');
    assert.ok(requestedUrls.some((u) => u.startsWith('https://api.binance.com/')));
    assert.ok(requestedUrls.some((u) => u.startsWith('https://data-api.binance.vision/')));

    // 2. Alpaca 503 -> automatic failover to Polygon using per-user encrypted secrets
    const pwHash = await hashPassword('FailoverDesk#2026');
    const [user] = await dbHandle.db
      .insert(schema.users)
      .values({
        email: 'failover@tvultra.io',
        displayName: 'Failover Desk',
        passwordHash: pwHash,
      })
      .returning();

    await upsertUserSecret(
      user.id,
      {
        providerId: 'alpaca',
        category: 'market_data',
        apiKey: 'ALP_KEY',
        apiSecret: 'ALP_SECRET',
      },
      { db: dbHandle.db },
    );
    await upsertUserSecret(
      user.id,
      {
        providerId: 'polygon',
        category: 'market_data',
        apiKey: 'POLY_KEY',
      },
      { db: dbHandle.db },
    );

    const msftSnap = await hub.fetchQuotesSnapshot(['MSFT'], user.id);
    assert.equal(msftSnap.MSFT.feedStatus, 'live');
    assert.equal(msftSnap.MSFT.price, 432.15);
    assert.equal(msftSnap.MSFT.provider, 'polygon');
  } finally {
    await hub.stop();
    await cacheBus.close();
    await closeDb(dbHandle);
    restoreEnv();
  }
});
