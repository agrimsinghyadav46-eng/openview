import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CanonicalBar,
  CanonicalTick,
  FeedStatus,
  ProviderFeedHealth,
} from '../../shared/marketDataTypes.js';
import { MemoryCacheBus } from '../cache/redisBus.js';
import { closeDb, createDb, runMigrations } from '../db/client.js';
import type { ConnectorCallbacks, ConnectorHistoricalRequest, MarketConnector } from './connectors/types.js';
import { MarketFeedHub } from './feedHub.js';
import { queryOhlcvBars, upsertOhlcvBars } from './ohlcvStore.js';

function bar(time: number, close: number): CanonicalBar {
  return { time, open: close, high: close + 1, low: close - 1, close, volume: 10 };
}

function makeFake(callbacks: ConnectorCallbacks, restBars: CanonicalBar[], failRest = false) {
  const subscribed = new Set<string>();
  const requests: ConnectorHistoricalRequest[] = [];
  const health = (status: FeedStatus): ProviderFeedHealth => ({
    provider: 'binance',
    assetClasses: ['crypto'],
    configured: true,
    connected: status === 'live',
    status,
    circuitState: 'closed',
    lastTickAt: null,
    lastError: null,
    reconnectAttempts: 0,
    subscribedSymbols: subscribed.size,
  });
  const connector: MarketConnector = {
    provider: 'binance',
    assetClasses: ['crypto'],
    isConfigured: () => true,
    supportsSymbol: (s) => s.endsWith('USDT'),
    start: async () => {},
    stop: async () => {},
    subscribe: (s) => s.forEach((x) => subscribed.add(x)),
    unsubscribe: () => {},
    getHealth: () => health('live'),
    fetchHistoricalBars: async (req) => {
      requests.push(req);
      if (failRest) throw new Error('REST down');
      return restBars;
    },
    fetchQuote: async (): Promise<CanonicalTick | null> => null,
  };
  return { connector, requests, subscribed, emit: (s: FeedStatus) => callbacks.onHealthChange?.(health(s)) };
}

async function setup(failRest: boolean) {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = new MemoryCacheBus({ sweepIntervalMs: 0 });
  let fake!: ReturnType<typeof makeFake>;
  const hub = new MarketFeedHub({
    db: dbHandle.db,
    cacheBus,
    autoSubscribeDefaults: false,
    connectorFactories: {
      binance: (cb) => {
        fake = makeFake(cb, [bar(1000, 100), bar(1060, 101), bar(1120, 102)], failRest);
        return fake.connector;
      },
    },
  });
  await upsertOhlcvBars('BTCUSDT', '1m', [bar(940, 99), bar(1000, 100)], 'binance', dbHandle.db);
  hub.subscribeSymbols(['BTCUSDT']);
  return { dbHandle, hub, fake, cleanup: () => closeDb(dbHandle) };
}

test('reconnect backfills missed bars from REST, resubscribes and never fabricates', async () => {
  const { dbHandle, hub, fake, cleanup } = await setup(false);
  try {
    fake.emit('live');
    fake.emit('reconnecting');
    assert.equal(hub.lastGapFill, null);
    fake.emit('live');
    const res = await hub.lastGapFill!;
    assert.deepEqual(res.symbols, ['BTCUSDT']);
    assert.equal(fake.requests[0].from, 1000);
    assert.ok(fake.subscribed.has('BTCUSDT'));
    const stored = await queryOhlcvBars('BTCUSDT', '1m', {}, dbHandle.db);
    assert.deepEqual(stored.bars.map((b) => b.time), [940, 1000, 1060, 1120]);
    assert.equal(stored.bars[3].close, 102);
  } finally {
    await cleanup();
  }
});

test('first live event is not a reconnect; REST failure leaves the gap empty', async () => {
  const { dbHandle, hub, fake, cleanup } = await setup(true);
  try {
    fake.emit('live');
    assert.equal(hub.lastGapFill, null);
    fake.emit('unavailable');
    fake.emit('live');
    const res = await hub.lastGapFill!;
    assert.equal(res.barsFilled, 0);
    assert.equal(res.errors.length, 1);
    const stored = await queryOhlcvBars('BTCUSDT', '1m', {}, dbHandle.db);
    assert.equal(stored.bars.length, 2);
  } finally {
    await cleanup();
  }
});
