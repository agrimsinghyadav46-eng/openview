import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SymbolInfo } from '../../../shared/types';
import { filterCatalog, mergeResults, moveActiveIndex, remoteKey } from './symbolSearchLogic';

const sym = (symbol: string, assetClass: string, name = symbol, exchange = 'X'): SymbolInfo =>
  ({ symbol, assetClass, name, exchange }) as unknown as SymbolInfo;

const catalog = [
  sym('AAPL', 'stocks', 'Apple Inc', 'NASDAQ'),
  sym('BTCUSDT', 'crypto', 'Bitcoin', 'BINANCE'),
  sym('EURUSD', 'forex', 'Euro / US Dollar', 'FX'),
];

test('empty query returns whole catalog, filter narrows it', () => {
  assert.equal(filterCatalog(catalog, '', 'all').length, 3);
  assert.deepEqual(filterCatalog(catalog, '  ', 'crypto').map((s) => s.symbol), ['BTCUSDT']);
});

test('one char and no-match queries', () => {
  assert.deepEqual(filterCatalog(catalog, 'a', 'stocks').map((s) => s.symbol), ['AAPL']);
  assert.equal(filterCatalog(catalog, 'zzzz', 'all').length, 0);
});

test('crypto vs stock symbol match by name and symbol', () => {
  assert.deepEqual(filterCatalog(catalog, 'bitcoin', 'all').map((s) => s.symbol), ['BTCUSDT']);
  assert.deepEqual(filterCatalog(catalog, 'aapl', 'crypto'), []);
});

test('remote results for an older query are ignored (fast typing)', () => {
  const remote = { key: remoteKey('ap', 'all'), symbols: [sym('APLE', 'stocks')] };
  assert.equal(mergeResults(catalog, 'app', 'all', remote).length, 1);
  assert.deepEqual(mergeResults(catalog, 'ap', 'all', remote).map((s) => s.symbol), ['AAPL', 'APLE']);
});

test('remote results are deduped and respect the asset filter', () => {
  const remote = {
    key: remoteKey('btc', 'crypto'),
    symbols: [sym('btcusdt', 'crypto'), sym('BTCEUR', 'crypto'), sym('BTCX', 'stocks')],
  };
  assert.deepEqual(
    mergeResults(catalog, 'btc', 'crypto', remote).map((s) => s.symbol),
    ['BTCUSDT', 'BTCEUR'],
  );
});

test('remote results ignored for queries under 2 chars', () => {
  const remote = { key: remoteKey('a', 'all'), symbols: [sym('ZZZ', 'stocks')] };
  assert.equal(mergeResults(catalog, 'a', 'all', remote).some((s) => s.symbol === 'ZZZ'), false);
});

test('moveActiveIndex wraps and handles empty list', () => {
  assert.equal(moveActiveIndex(-1, 'ArrowDown', 3), 0);
  assert.equal(moveActiveIndex(2, 'ArrowDown', 3), 0);
  assert.equal(moveActiveIndex(0, 'ArrowUp', 3), 2);
  assert.equal(moveActiveIndex(5, 'x', 3), 2);
  assert.equal(moveActiveIndex(0, 'ArrowDown', 0), -1);
});
