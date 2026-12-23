import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHeatmapSnapshot,
  classifyVolatilityCluster,
  computeSquarifiedTreemap,
  getHeatmapTilePalette,
  normalizeSectorGroup,
  parseMarketCapUsd,
  type RawHeatmapInstrumentInput,
} from './heatmapAnalytics';

test('parseMarketCapUsd parses T/B/M suffixes and falls back cleanly', () => {
  assert.equal(parseMarketCapUsd('3.48T', 'stocks'), 3.48e12);
  assert.equal(parseMarketCapUsd('395B', 'crypto'), 395e9);
  assert.equal(parseMarketCapUsd('750M', 'stocks'), 750e6);
  assert.ok(parseMarketCapUsd(undefined, 'metals', 200_000, 3650) >= 1e9);
});

test('classifyVolatilityCluster partitions compressed, normal, elevated, and extreme regimes', () => {
  assert.equal(classifyVolatilityCluster(0.5, 1.5).cluster, 'compressed');
  assert.equal(classifyVolatilityCluster(1.5, 1.5).cluster, 'normal');
  assert.equal(classifyVolatilityCluster(2.2, 1.5).cluster, 'elevated');
  assert.equal(classifyVolatilityCluster(3.1, 1.5).cluster, 'extreme');
});

test('computeSquarifiedTreemap fills bounds with zero overlap and exact area conservation', () => {
  const items = [
    { id: 'AAPL', value: 3.48e12 },
    { id: 'NVDA', value: 3.46e12 },
    { id: 'MSFT', value: 3.11e12 },
    { id: 'AMZN', value: 2.18e12 },
    { id: 'TSLA', value: 1.08e12 },
    { id: 'NFLX', value: 371e9 },
  ];

  const nodes = computeSquarifiedTreemap(items, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(nodes.length, items.length);

  let totalArea = 0;
  for (const n of nodes) {
    assert.ok(n.width > 0 && n.height > 0, `Tile ${n.item.id} must have positive dimensions`);
    assert.ok(n.x >= -1e-6 && n.y >= -1e-6);
    assert.ok(n.x + n.width <= 100 + 1e-4);
    assert.ok(n.y + n.height <= 100 + 1e-4);
    totalArea += n.width * n.height;
  }
  assert.ok(Math.abs(totalArea - 10_000) < 0.5, `Expected total area ~10000, got ${totalArea}`);

  // Pairwise non-overlap check
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      assert.ok(
        overlapX <= 1e-4 || overlapY <= 1e-4,
        `Tiles ${a.item.id} and ${b.item.id} overlap (${overlapX} x ${overlapY})`,
      );
    }
  }
});

test('buildHeatmapSnapshot computes sector rollups, breadth, volatility clusters, and opportunities', () => {
  const sample: RawHeatmapInstrumentInput[] = [
    {
      symbol: 'NVDA',
      name: 'NVIDIA Corporation',
      exchange: 'NASDAQ',
      assetClass: 'stocks',
      sector: 'Semiconductors',
      price: 148.5,
      change: 5.4,
      changePercent: 3.77,
      dayHigh: 150.2,
      dayLow: 142.1,
      volume: 290_000_000,
      avgVolume30d: 215_000_000,
      marketCap: '3.46T',
      baselineDailyVol: 0.028,
    },
    {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NASDAQ',
      assetClass: 'stocks',
      sector: 'Technology',
      price: 230.0,
      change: 0.5,
      changePercent: 0.22,
      dayHigh: 230.9,
      dayLow: 229.4,
      volume: 38_000_000,
      avgVolume30d: 44_000_000,
      marketCap: '3.48T',
      baselineDailyVol: 0.017,
    },
    {
      symbol: 'XAUUSD',
      name: 'Gold Spot',
      exchange: 'OANDA',
      assetClass: 'metals',
      sector: 'Precious Metal',
      price: 3660,
      change: -92,
      changePercent: -2.45,
      dayHigh: 3765,
      dayLow: 3648,
      volume: 280_000,
      avgVolume30d: 218_000,
      baselineDailyVol: 0.011,
    },
  ];

  assert.equal(normalizeSectorGroup('Semiconductors', 'stocks'), 'Technology & AI');
  assert.equal(normalizeSectorGroup('Automotive & Energy', 'stocks'), 'Consumer & Media');
  assert.equal(normalizeSectorGroup('Precious Metal', 'metals'), 'Metals');

  const snap = buildHeatmapSnapshot(sample, { source: 'live' });
  assert.equal(snap.breadth.total, 3);
  assert.equal(snap.breadth.advancing, 2);
  assert.equal(snap.breadth.declining, 1);
  assert.equal(snap.sectors.length, 2);
  assert.ok(snap.opportunities.length >= 2, 'Expected NVDA breakout and XAUUSD flush opportunities');

  const nvda = snap.instruments.find((i) => i.symbol === 'NVDA');
  const xau = snap.instruments.find((i) => i.symbol === 'XAUUSD');
  assert.equal(nvda?.opportunityKind, 'breakout');
  assert.equal(nvda?.feedStatus, 'live');
  assert.equal(nvda?.hasLivePrice, true);
  assert.equal(xau?.volatilityCluster, 'extreme');
  assert.equal(xau?.opportunityKind, 'reversal');
});

test('buildHeatmapSnapshot excludes unavailable instruments from breadth, weighted averages, and opportunities while keeping sector visibility', () => {
  const sample: RawHeatmapInstrumentInput[] = [
    {
      symbol: 'BTCUSDT',
      name: 'Bitcoin / TetherUS',
      exchange: 'BINANCE',
      assetClass: 'crypto',
      sector: 'Cryptocurrency',
      price: 94_000,
      change: 3_600,
      changePercent: 3.98,
      dayHigh: 95_200,
      dayLow: 89_500,
      volume: 42_000,
      avgVolume30d: 31_500,
      marketCap: '1.85T',
      baselineVolPct: 2.95,
      baselineSource: 'rolling_30d',
      feedStatus: 'live',
      feedProvider: 'binance',
      hasLivePrice: true,
    },
    {
      symbol: 'ETHUSDT',
      name: 'Ethereum / TetherUS',
      exchange: 'BINANCE',
      assetClass: 'crypto',
      sector: 'Cryptocurrency',
      price: 3_300,
      change: -66,
      changePercent: -1.96,
      dayHigh: 3_410,
      dayLow: 3_250,
      volume: 450_000,
      avgVolume30d: 420_000,
      marketCap: '395B',
      baselineSource: 'insufficient_history',
      feedStatus: 'delayed',
      feedProvider: 'binance',
      staleSince: 1_795_000_000_000,
      hasLivePrice: true,
    },
    {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NASDAQ',
      assetClass: 'stocks',
      sector: 'Technology',
      price: 0,
      change: 15,
      changePercent: 9.5, // bogus residual numbers MUST be ignored when unavailable
      dayHigh: 250,
      dayLow: 200,
      volume: 50_000_000,
      avgVolume30d: 44_000_000,
      marketCap: '3.48T',
      feedStatus: 'unavailable',
      feedReason: 'Configure Alpaca/Polygon credentials in Connections to stream US equities',
      hasLivePrice: false,
    },
    {
      symbol: 'XAUUSD',
      name: 'Gold Spot',
      exchange: 'OANDA',
      assetClass: 'metals',
      sector: 'Precious Metal',
      price: 0,
      change: 0,
      changePercent: 0,
      dayHigh: 0,
      dayLow: 0,
      volume: 0,
      avgVolume30d: 218_000,
      feedStatus: 'unavailable',
      feedReason: 'Configure TwelveData/Finnhub/OANDA credentials',
      hasLivePrice: false,
    },
  ];

  const snap = buildHeatmapSnapshot(sample);

  assert.equal(snap.feedStatus, 'live');
  assert.equal(snap.source, 'live');
  assert.equal(snap.breadth.total, 4);
  assert.equal(snap.breadth.liveCount, 1);
  assert.equal(snap.breadth.delayedCount, 1);
  assert.equal(snap.breadth.unavailableCount, 2);
  // Only BTCUSDT (advancing) and ETHUSDT (declining) count toward breadth
  assert.equal(snap.breadth.advancing, 1);
  assert.equal(snap.breadth.declining, 1);
  assert.equal(snap.breadth.unchanged, 0);

  // Weighted change uses only priced weights (1.85T * 3.98% + 0.395T * -1.96%) / 2.245T ≈ 2.94%
  const expectedWeighted = Number(((1.85e12 * 3.98 + 395e9 * -1.96) / (1.85e12 + 395e9)).toFixed(2));
  assert.equal(snap.breadth.weightedChangePercent, expectedWeighted);

  // Sectors still retain unavailable groups so treemap structure stays intact
  assert.equal(snap.sectors.length, 3);
  const techSector = snap.sectors.find((s) => s.sectorGroup === 'Technology & AI');
  assert.ok(techSector, 'Unavailable equities sector should still appear in sector list');
  assert.equal(techSector.count, 1);
  assert.equal(techSector.liveCount, 0);
  assert.equal(techSector.unavailableCount, 1);
  assert.equal(techSector.advancing, 0);
  assert.equal(techSector.declining, 0);
  assert.equal(techSector.weightedChangePercent, 0);
  assert.equal(techSector.avgVolatilityRatio, 0);

  // Unavailable instruments have zeroed prices/vol and never appear in opportunities
  const aapl = snap.instruments.find((i) => i.symbol === 'AAPL')!;
  assert.equal(aapl.feedStatus, 'unavailable');
  assert.equal(aapl.hasLivePrice, false);
  assert.equal(aapl.price, 0);
  assert.equal(aapl.changePercent, 0);
  assert.equal(aapl.baselineSource, 'unavailable');
  assert.equal(aapl.opportunityKind, null);
  assert.ok(snap.opportunities.every((o) => o.symbol !== 'AAPL' && o.symbol !== 'XAUUSD'));

  // Rolling 30d baseline and insufficient_history propagate faithfully
  const btc = snap.instruments.find((i) => i.symbol === 'BTCUSDT')!;
  const eth = snap.instruments.find((i) => i.symbol === 'ETHUSDT')!;
  assert.equal(btc.baselineSource, 'rolling_30d');
  assert.equal(btc.baselineVolPct, 2.95);
  assert.equal(eth.baselineSource, 'insufficient_history');
  assert.equal(eth.feedStatus, 'delayed');
  assert.equal(eth.staleSince, 1_795_000_000_000);
});

test('buildHeatmapSnapshot handles all-unavailable universe cleanly and tile palette uses neutral colors', () => {
  const allUnavail = buildHeatmapSnapshot([
    {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NASDAQ',
      assetClass: 'stocks',
      sector: 'Technology',
      price: 0,
      change: 0,
      changePercent: 0,
      dayHigh: 0,
      dayLow: 0,
      volume: 0,
      avgVolume30d: 44_000_000,
      marketCap: '3.48T',
      feedStatus: 'unavailable',
      hasLivePrice: false,
    },
  ]);

  assert.equal(allUnavail.feedStatus, 'unavailable');
  assert.equal(allUnavail.source, 'unavailable');
  assert.equal(allUnavail.breadth.total, 1);
  assert.equal(allUnavail.breadth.unavailableCount, 1);
  assert.equal(allUnavail.breadth.weightedChangePercent, 0);
  assert.equal(allUnavail.breadth.avgVolatilityRatio, 0);
  assert.equal(allUnavail.opportunities.length, 0);

  const darkPalette = getHeatmapTilePalette(allUnavail.instruments[0], 'performance', 'dark');
  const lightPalette = getHeatmapTilePalette(allUnavail.instruments[0], 'volatility', 'light');
  assert.equal(darkPalette.bg, '#121216');
  assert.equal(lightPalette.bg, '#f4f4f6');
});
