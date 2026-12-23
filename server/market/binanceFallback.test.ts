import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { BinanceConnector } from './connectors/binanceConnector.js';
import type { FetchLike, WebSocketLike } from './connectors/types.js';

const KLINES = [[1733011200000, '94000.0', '95000.0', '93500.0', '94800.0', '1250.5']];
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const BAR_REQ = { symbol: 'BTCUSDT', timeframe: '1D', limit: 10 } as const;

test('REST: primary timeout -> mirror is used, remembered, then both failing throws', async () => {
  const urls: string[] = [];
  let primaryDown = true;
  let mirrorDown = false;
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith('https://api.binance.com')) {
      if (primaryDown) throw new Error('timeout');
      return json(KLINES);
    }
    if (mirrorDown) throw new Error('mirror down');
    return json(KLINES);
  }) as FetchLike;

  const c = new BinanceConnector({ fetchFn, restTimeoutMs: 50 });
  const bars = await c.fetchHistoricalBars(BAR_REQ);
  assert.equal(bars.length, 1);
  assert.deepEqual(
    urls.map((u) => new URL(u).host),
    ['api.binance.com', 'data-api.binance.vision'],
  );

  // Remembered: the next request goes straight to the mirror.
  urls.length = 0;
  await c.fetchHistoricalBars(BAR_REQ);
  assert.deepEqual(
    urls.map((u) => new URL(u).host),
    ['data-api.binance.vision'],
  );

  // Both down: error (feed unavailable), no fabricated bars.
  mirrorDown = true;
  await assert.rejects(() => c.fetchHistoricalBars(BAR_REQ));
  primaryDown = true;
});

test('REST: 4xx from the primary is not retried on the mirror', async () => {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return json({ msg: 'bad symbol' }, 400);
  }) as FetchLike;
  const c = new BinanceConnector({ fetchFn });
  await assert.rejects(() => c.fetchHistoricalBars(BAR_REQ));
  assert.equal(urls.length, 1);
});

class FakeWs extends EventEmitter implements WebSocketLike {
  readyState = 0;
  constructor(readonly url: string) {
    super();
  }
  send(): void {}
  close(): void {}
  terminate(): void {}
  ping(): void {}
}

test('WS: failed primary handshake switches to data-stream.binance.vision and stays', async () => {
  const sockets: FakeWs[] = [];
  const c = new BinanceConnector({
    wsFactory: (url) => {
      const ws = new FakeWs(url);
      sockets.push(ws);
      return ws as unknown as WebSocketLike;
    },
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    backoffJitterRatio: 0,
  });
  try {
    c.subscribe(['BTCUSDT']);
    await c.start();
    assert.ok(sockets[0].url.startsWith('wss://stream.binance.com:9443/stream'));
    sockets[0].emit('error', new Error('connect timeout'));
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(sockets.length >= 2);
    assert.ok(sockets[1].url.startsWith('wss://data-stream.binance.vision/stream'));
    sockets[1].readyState = 1;
    sockets[1].emit('open');
    sockets[1].emit('close', 1006);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(sockets[2].url.startsWith('wss://data-stream.binance.vision/stream'));
  } finally {
    await c.stop();
  }
});
