import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCacheBus } from '../cache/redisBus.js';
import { closeDb, createDb, runMigrations } from '../db/client.js';
import { CANONICAL_CATALOG, getProviderSymbol } from './catalog.js';
import {
  assertYahooUrl,
  parseYahooBars,
  YahooConnector,
} from './connectors/yahooConnector.js';
import { MarketFeedHub } from './feedHub.js';

// Network is mocked here only; production code never fabricates prices.
function chartPayload(price = 123.45) {
  return {
    chart: {
      error: null,
      result: [
        {
          meta: { regularMarketPrice: price, chartPreviousClose: 120, regularMarketTime: 1_700_000_000 },
          timestamp: [1_700_000_000, 1_700_086_400, 1_700_172_800],
          indicators: {
            quote: [
              {
                open: [100, null, 102],
                high: [101, null, 105],
                low: [99, null, 101],
                close: [100.5, null, 104],
                volume: [10, null, 30],
              },
            ],
          },
        },
      ],
    },
  };
}

function mockFetch(calls: string[], ok = true): typeof fetch {
  return (async (input: unknown) => {
    calls.push(String(input));
    if (!ok) return new Response('nope', { status: 429 });
    return new Response(JSON.stringify(chartPayload()), { status: 200 });
  }) as typeof fetch;
}

// Yahoo Finance has no XAU/XAG vs EUR series, so these stay key-only (shown as Feed Unavailable).
const NO_KEYLESS_SOURCE = new Set(['XAUEUR', 'XAGEUR']);

test('catalog maps every non-crypto instrument to a Yahoo symbol and lists yahoo last', () => {
  for (const spec of CANONICAL_CATALOG) {
    if (spec.assetClass === 'crypto') {
      assert.equal(spec.providerSymbols.yahoo, undefined, spec.symbol);
      assert.ok(spec.preferredProviders.includes('binance'));
      continue;
    }
    if (NO_KEYLESS_SOURCE.has(spec.symbol)) continue;
    assert.ok(spec.providerSymbols.yahoo, `${spec.symbol} lacks a Yahoo symbol`);
    assert.equal(spec.preferredProviders.at(-1), 'yahoo', spec.symbol);
  }
});

test('Yahoo symbol mapping examples', () => {
  assert.equal(getProviderSymbol('AAPL', 'yahoo'), 'AAPL');
  assert.equal(getProviderSymbol('SPX', 'yahoo'), '^GSPC');
  assert.equal(getProviderSymbol('EURUSD', 'yahoo'), 'EURUSD=X');
  assert.equal(getProviderSymbol('XAUUSD', 'yahoo'), 'GC=F');
  assert.equal(getProviderSymbol('DXY', 'yahoo'), 'DX-Y.NYB');
});

test('parseYahooBars skips null candles and sorts', () => {
  const bars = parseYahooBars(chartPayload());
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { time: 1_700_000_000, open: 100, high: 101, low: 99, close: 100.5, volume: 10 });
});

test('assertYahooUrl only allows the allow-listed Yahoo hosts over https', () => {
  assert.doesNotThrow(() => assertYahooUrl('https://query1.finance.yahoo.com/v8/finance/chart/AAPL'));
  assert.throws(() => assertYahooUrl('https://evil.example.com/v8/finance/chart/AAPL'));
  assert.throws(() => assertYahooUrl('https://query1.finance.yahoo.com.evil.com/x'));
  assert.throws(() => assertYahooUrl('http://query1.finance.yahoo.com/x'));
});

test('YahooConnector quote is delayed and labelled; failures throw (no fake price)', async () => {
  const calls: string[] = [];
  const ok = new YahooConnector({ fetchFn: mockFetch(calls) });
  assert.equal(ok.isConfigured(), true);
  const tick = await ok.fetchQuote('AAPL');
  assert.equal(tick?.price, 123.45);
  assert.equal(tick?.feedStatus, 'delayed');
  assert.match(tick?.feedReason ?? '', /Yahoo Finance/);
  assert.match(calls[0], /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/AAPL/);

  const bad = new YahooConnector({ fetchFn: mockFetch([], false) });
  await assert.rejects(() => bad.fetchQuote('AAPL'));
  assert.equal(bad.getHealth().status, 'unavailable');
});

test('hub with no keys falls back to Yahoo (delayed) and reports unavailable when it fails', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = new MemoryCacheBus({ sweepIntervalMs: 0 });
  try {
    const calls: string[] = [];
    const hub = new MarketFeedHub({
      db: dbHandle.db,
      cacheBus,
      fetchFn: mockFetch(calls),
      autoSubscribeDefaults: false,
    });
    const hist = await hub.fetchHistoricalBars('AAPL', '1D');
    assert.equal(hist.provider, 'yahoo');
    assert.equal(hist.feedStatus, 'delayed');
    assert.ok(hist.bars.length > 0);
    assert.match(hist.feedReason ?? '', /Yahoo Finance/);

    const quotes = await hub.fetchQuotesSnapshot(['EURUSD']);
    assert.equal(quotes.EURUSD.provider, 'yahoo');
    assert.equal(quotes.EURUSD.feedStatus, 'delayed');
    assert.equal(quotes.EURUSD.hasLivePrice, true);

    const failing = new MarketFeedHub({
      db: dbHandle.db,
      cacheBus: new MemoryCacheBus({ sweepIntervalMs: 0 }),
      fetchFn: mockFetch([], false),
      autoSubscribeDefaults: false,
    });
    const failed = await failing.fetchHistoricalBars('MSFT', '1D');
    assert.equal(failed.feedStatus, 'unavailable');
    assert.equal(failed.bars.length, 0);
  } finally {
    await closeDb(dbHandle);
  }
});
