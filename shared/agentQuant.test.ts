import test from 'node:test';
import assert from 'node:assert/strict';
import type { OHLCVBar } from './types';
import {
  buildWatchlistScanRow,
  computeMarketTelemetry,
  computeTradePlanSizing,
  detectClusteredLevels,
} from './agentQuant';
import { runParameterSweep, runStrategyBacktest } from './strategyEngine';
import {
  auditStrategyDescriptionAndSpec,
  parseNaturalLanguageToRuleSpec,
} from '../server/services/strategyCompiler';

function generateTrendingBars(count: number, startPrice: number, driftPerBar: number): OHLCVBar[] {
  const bars: OHLCVBar[] = [];
  let price = startPrice;
  const baseTime = 1_700_000_000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.35) * (startPrice * 0.012);
    const open = price;
    const close = Math.max(1, startPrice + i * driftPerBar + wave);
    const high = Math.max(open, close) + startPrice * 0.008;
    const low = Math.max(0.5, Math.min(open, close) - startPrice * 0.008);
    bars.push({
      time: baseTime + i * 86400,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000 + (i % 7) * 150_000,
    });
    price = close;
  }
  return bars;
}

test('computeMarketTelemetry identifies bullish trend regime and computes core indicators', () => {
  const bars = generateTrendingBars(260, 100, 0.45);
  const tel = computeMarketTelemetry('AAPL', '1D', bars);

  assert.equal(tel.symbol, 'AAPL');
  assert.equal(tel.barCount, 260);
  assert.ok(tel.ema9 !== null && tel.ema20 !== null && tel.ema50 !== null);
  assert.ok(tel.ema9! > tel.ema50!, 'Fast EMA should exceed slow EMA in uptrend');
  assert.ok(tel.rsi14 !== null && tel.rsi14 > 50, 'RSI should be bullish');
  assert.ok(tel.biasScore > 20, `Expected bullish biasScore, got ${tel.biasScore}`);
  assert.ok(tel.pocPrice !== null && tel.vahPrice !== null && tel.valPrice !== null);
  assert.ok(tel.vahPrice! >= tel.pocPrice! && tel.pocPrice! >= tel.valPrice!);
});

test('detectClusteredLevels partitions support below close and resistance above close', () => {
  const bars = generateTrendingBars(180, 150, 0.05);
  const lastClose = bars[bars.length - 1].close;
  const levels = detectClusteredLevels(bars, 2, 3);

  assert.ok(levels.length > 0, 'Should detect fractal S/R levels');
  for (const lvl of levels) {
    if (lvl.kind === 'support') {
      assert.ok(lvl.price < lastClose, `Support ${lvl.price} must be < close ${lastClose}`);
    } else {
      assert.ok(lvl.price >= lastClose, `Resistance ${lvl.price} must be >= close ${lastClose}`);
    }
  }
});

test('computeTradePlanSizing computes exact R:R, position qty, and clamps inverted stops', () => {
  const longPlan = computeTradePlanSizing({
    side: 'long',
    entry: 100,
    stop: 95,
    target: 115,
    accountSize: 100_000,
    riskPct: 1,
  });
  assert.equal(longPlan.riskPerUnit, 5);
  assert.equal(longPlan.rewardPerUnit, 15);
  assert.equal(longPlan.riskRewardRatio, 3);
  assert.equal(longPlan.riskAmountUsd, 1000);
  assert.equal(longPlan.positionQty, 200);

  // Inverted short stop (stop < entry) must be clamped above entry
  const shortPlan = computeTradePlanSizing({
    side: 'short',
    entry: 200,
    stop: 180, // invalid for short
    target: 220, // invalid for short
    accountSize: 50_000,
    riskPct: 2,
  });
  assert.ok(shortPlan.stop > shortPlan.entry, 'Short stop must be clamped above entry');
  assert.ok(shortPlan.target < shortPlan.entry, 'Short target must be clamped below entry');
  assert.ok(shortPlan.riskRewardRatio >= 1.5);
});

test('buildWatchlistScanRow ranks trending assets with clear setup labels', () => {
  const bullBars = generateTrendingBars(220, 100, 0.5);
  const bearBars = generateTrendingBars(220, 300, -0.5);
  const bullRow = buildWatchlistScanRow(computeMarketTelemetry('NVDA', '1D', bullBars));
  const bearRow = buildWatchlistScanRow(computeMarketTelemetry('XYZ', '1D', bearBars));

  assert.ok(bullRow.biasScore > 0);
  assert.ok(bearRow.biasScore < 0);
  assert.ok(bullRow.setupLabel.length > 0);
});

test('zero-lookahead auditor blocks future-bar bias and accepts valid rules for backtest + sweep', () => {
  const badSpec = parseNaturalLanguageToRuleSpec(
    'Buy when tomorrow close is higher than today close',
    'AAPL',
    '1D',
  );
  const badIssues = auditStrategyDescriptionAndSpec(
    'Buy when tomorrow close is higher than today close',
    badSpec,
  );
  assert.ok(
    badIssues.some((i) => i.severity === 'critical' && i.code === 'LOOKAHEAD_BIAS'),
    'Must block lookahead bias',
  );

  const goodDesc =
    'Buy when EMA 9 crosses above EMA 21 and RSI 14 > 45; exit when EMA 9 crosses below EMA 21; stop loss 2%, take profit 5%';
  const goodSpec = parseNaturalLanguageToRuleSpec(goodDesc, 'AAPL', '1D');
  const goodIssues = auditStrategyDescriptionAndSpec(goodDesc, goodSpec);
  assert.equal(
    goodIssues.filter((i) => i.severity === 'critical').length,
    0,
    'Valid strategy should have zero critical audit issues',
  );

  const bars = generateTrendingBars(260, 100, 0.25);
  const report = runStrategyBacktest(bars, goodSpec);
  assert.equal(report.barCount, 260);
  assert.ok(report.equityCurve.length > 0);
  assert.ok(Number.isFinite(report.sharpeRatio));

  const sweep = runParameterSweep(bars, goodSpec, 'sharpeRatio');
  assert.ok(sweep.ok);
  assert.ok(sweep.results.length > 0);
});
