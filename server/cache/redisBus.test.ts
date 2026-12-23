import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryCacheBus,
  RedisCacheBus,
  createCacheBus,
} from './redisBus.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('MemoryCacheBus supports get/set/del, JSON helpers, prefix isolation, and TTL expiry', async () => {
  const bus = new MemoryCacheBus({ keyPrefix: 'test:', sweepIntervalMs: 0 });
  try {
    assert.equal(bus.mode, 'memory');
    assert.equal(await bus.get('missing'), null);
    assert.equal(await bus.del('missing'), 0);

    await bus.set('greeting', 'hello');
    assert.equal(await bus.get('greeting'), 'hello');
    assert.equal(await bus.del('greeting'), 1);
    assert.equal(await bus.get('greeting'), null);

    await bus.setJson('quote:BTCUSD', { last: 99_500.25, source: 'binance' }, 5);
    const quote = await bus.getJson<{ last: number; source: string }>('quote:BTCUSD');
    assert.deepEqual(quote, { last: 99_500.25, source: 'binance' });

    // Short TTL expires cleanly
    await bus.set('ephemeral', 'temp-val', 0.06);
    assert.equal(await bus.get('ephemeral'), 'temp-val');
    await sleep(90);
    assert.equal(await bus.get('ephemeral'), null);
    assert.equal(await bus.del('ephemeral'), 0);

    // Invalid TTL rejected
    await assert.rejects(() => bus.set('bad', '1', 0));
    await assert.rejects(() => bus.set('bad', '1', -5));
  } finally {
    await bus.close();
  }
});

test('MemoryCacheBus incrWithTtl enforces fixed-window counters and resets after expiry', async () => {
  const bus = new MemoryCacheBus({ sweepIntervalMs: 0 });
  try {
    const r1 = await bus.incrWithTtl('rl:user1', 0.08);
    assert.equal(r1.count, 1);
    assert.ok(r1.ttlRemainingSeconds >= 1);

    const r2 = await bus.incrWithTtl('rl:user1', 0.08);
    assert.equal(r2.count, 2);

    const r3 = await bus.incrWithTtl('rl:user1', 0.08);
    assert.equal(r3.count, 3);

    // Wait for window expiry -> counter resets to 1
    await sleep(110);
    const r4 = await bus.incrWithTtl('rl:user1', 10);
    assert.equal(r4.count, 1);
    assert.ok(r4.ttlRemainingSeconds <= 10 && r4.ttlRemainingSeconds >= 9);

    // Non-integer key rejects
    await bus.set('non_int', 'abc');
    await assert.rejects(() => bus.incrWithTtl('non_int', 10));
  } finally {
    await bus.close();
  }
});

test('MemoryCacheBus pub/sub delivers across subscribers, isolates errors, and unsubscribes cleanly', async () => {
  const bus = createCacheBus({ mode: 'memory' });
  try {
    const receivedA: Array<{ ch: string; msg: string }> = [];
    const receivedB: Array<{ ch: string; msg: string }> = [];
    const receivedOther: string[] = [];

    const unsubA = await bus.subscribe('ticks:BTCUSD', (msg, ch) => {
      receivedA.push({ ch, msg });
    });
    const unsubThrowing = await bus.subscribe('ticks:BTCUSD', () => {
      throw new Error('Subscriber crash should be isolated');
    });
    const unsubB = await bus.subscribe('ticks:BTCUSD', (msg, ch) => {
      receivedB.push({ ch, msg });
    });
    const unsubOther = await bus.subscribe('ticks:ETHUSD', (msg) => {
      receivedOther.push(msg);
    });

    const deliveredCount = await bus.publishJson('ticks:BTCUSD', { price: 100_000 });
    assert.equal(deliveredCount, 3);
    assert.equal(receivedA.length, 1);
    assert.equal(receivedB.length, 1);
    assert.equal(receivedOther.length, 0);
    assert.deepEqual(JSON.parse(receivedA[0].msg), { price: 100_000 });
    assert.equal(receivedA[0].ch, 'ticks:BTCUSD');

    // Unsubscribe A and throwing listener (verify double-unsub is safe)
    await unsubA();
    await unsubA();
    await unsubThrowing();

    const count2 = await bus.publish('ticks:BTCUSD', 'second-tick');
    assert.equal(count2, 1);
    assert.equal(receivedA.length, 1);
    assert.equal(receivedB.length, 2);
    assert.equal(receivedB[1].msg, 'second-tick');

    await unsubB();
    await unsubOther();

    assert.equal(await bus.publish('ticks:BTCUSD', 'nobody-listening'), 0);
  } finally {
    await bus.close();
  }
});

test('CacheBus healthCheck and close semantics, plus factory mode selection', async () => {
  const prevRedisUrl = process.env.REDIS_URL;
  try {
    delete process.env.REDIS_URL;
    const autoBus = createCacheBus();
    assert.equal(autoBus.mode, 'memory');

    const healthy = await autoBus.healthCheck();
    assert.equal(healthy.ok, true);
    assert.equal(healthy.mode, 'memory');

    await autoBus.close();
    const afterClose = await autoBus.healthCheck();
    assert.equal(afterClose.ok, false);
    await assert.rejects(() => autoBus.get('k'));

    // Explicit redis mode constructs RedisCacheBus with lazyConnect (no hanging sockets)
    const redisBus = createCacheBus({
      mode: 'redis',
      redisUrl: 'redis://127.0.0.1:63999',
      redisOptions: { retryStrategy: () => null, connectTimeout: 200 },
    });
    assert.ok(redisBus instanceof RedisCacheBus);
    assert.equal(redisBus.mode, 'redis');
    await redisBus.close();
    const closedRedisHealth = await redisBus.healthCheck();
    assert.equal(closedRedisHealth.ok, false);
    assert.equal(closedRedisHealth.mode, 'redis');
  } finally {
    if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = prevRedisUrl;
  }
});
