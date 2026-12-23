import assert from 'node:assert/strict';
import test from 'node:test';
import { BinanceConnector } from './connectors/binanceConnector.js';
import type { FetchLike } from './connectors/types.js';
import { YahooConnector } from './connectors/yahooConnector.js';
import { describeDbOpenFailure, withTimeout } from '../db/client.js';

// Network is mocked here only; production code never fabricates prices.
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const quote = (price: number) => ({
  chart: { error: null, result: [{ meta: { regularMarketPrice: price, regularMarketTime: 1_700_000_000 } }] },
});
const tick = () => new Promise((r) => setTimeout(r, 20));

test('D3: Yahoo polls do not overlap while one is in flight', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fetchFn = (async () => {
    calls += 1;
    await gate;
    return json(quote(100));
  }) as FetchLike;
  const c = new YahooConnector({ fetchFn, pollIntervalMs: 60_000 });
  await c.start();
  c.subscribe(['AAPL']);
  await tick();
  c.subscribe(['MSFT']); // would start a second round if there were no guard
  await tick();
  assert.equal(calls, 1);
  release();
  await tick();
  await c.stop();
});

test('D3: Yahoo backs off after 429 and skips polls until the delay ends', async () => {
  let calls = 0;
  let now = 1_000_000;
  const fetchFn = (async () => {
    calls += 1;
    return json({}, 429);
  }) as FetchLike;
  const c = new YahooConnector({ fetchFn, now: () => now, pollIntervalMs: 60_000 });
  await c.start();
  c.subscribe(['AAPL']);
  await tick();
  assert.equal(calls, 1);
  c.subscribe(['MSFT']);
  await tick();
  assert.equal(calls, 1, 'no request during backoff');
  now += 10 * 60_000;
  c.subscribe(['NVDA']);
  await tick();
  assert.ok(calls > 1, 'polls again after backoff');
  await c.stop();
});

test('D4: one failing symbol does not mark Yahoo unavailable; all failing does', async () => {
  const fetchFn = (async (input: string | URL | Request) =>
    String(input).includes('/MSFT') ? json({}, 404) : json(quote(150))) as FetchLike;
  const c = new YahooConnector({ fetchFn });
  assert.ok(await c.fetchQuote('AAPL'));
  await assert.rejects(() => c.fetchQuote('MSFT'));
  assert.equal(c.getHealth().status, 'delayed');
  assert.equal(c.getHealth().connected, true);
  assert.deepEqual(Object.keys(c.getSymbolErrors()), ['MSFT']);

  const allBad = new YahooConnector({ fetchFn: (async () => json({}, 404)) as FetchLike });
  await assert.rejects(() => allBad.fetchQuote('AAPL'));
  assert.equal(allBad.getHealth().status, 'unavailable');
  assert.equal(allBad.getHealth().connected, false);
});

for (const status of [429, 418]) {
  test(`D5: Binance ${status} on the primary goes to the mirror`, async () => {
    const hosts: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      hosts.push(url.host);
      if (url.host === 'api.binance.com') return json({ msg: 'limit' }, status);
      return json([[1733011200000, '94000.0', '95000.0', '93500.0', '94800.0', '1250.5']]);
    }) as FetchLike;
    const c = new BinanceConnector({ fetchFn });
    const bars = await c.fetchHistoricalBars({ symbol: 'BTCUSDT', timeframe: '1D', limit: 10 });
    assert.equal(bars.length, 1);
    assert.deepEqual(hosts, ['api.binance.com', 'data-api.binance.vision']);
  });
}

test('D1: withTimeout rejects a hung close; failure message names folder and recovery', async () => {
  await assert.rejects(() => withTimeout(new Promise(() => {}), 20, 'PGlite close'), /timed out/);
  assert.equal(await withTimeout(Promise.resolve(7), 20, 'x'), 7);
  const msg = describeDbOpenFailure('C:\\data\\pglite', new Error('PGlite failed to initialize properly'));
  assert.match(msg, /C:\\data\\pglite/);
  assert.match(msg, /restore/i);
  assert.match(msg, /move it aside/i);
});
