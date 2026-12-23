import type { OHLCVBar, Timeframe } from './types.js';
import { computeOperandSeries } from './strategyEngine.js';

export interface ClusteredLevel {
  price: number;
  kind: 'support' | 'resistance';
  touches: number;
  strength: 'major' | 'moderate' | 'minor';
}

export interface MarketTelemetrySnapshot {
  symbol: string;
  timeframe: Timeframe;
  barCount: number;
  lastTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  changePct20: number;
  ema9: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  rsi14: number | null;
  adx14: number | null;
  atr14: number | null;
  atrPct: number | null;
  vwap: number | null;
  bbUpper: number | null;
  bbLower: number | null;
  macdHist: number | null;
  supertrendDir: number | null;
  volumeRatio20: number | null;
  regime: 'STRONG_BULL_TREND' | 'STRONG_BEAR_TREND' | 'BULL_PULLBACK' | 'BEAR_RALLY' | 'RANGE_CHOP';
  biasScore: number; // -100 to +100
  supportLevels: ClusteredLevel[];
  resistanceLevels: ClusteredLevel[];
  pocPrice: number | null;
  vahPrice: number | null;
  valPrice: number | null;
  swingHigh: { time: number; price: number } | null;
  swingLow: { time: number; price: number } | null;
}

export interface TradePlanSizing {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  target: number;
  riskPerUnit: number;
  rewardPerUnit: number;
  riskRewardRatio: number;
  riskAmountUsd: number;
  positionQty: number;
  notionalUsd: number;
  stopDistancePct: number;
  targetDistancePct: number;
}

export interface WatchlistScanRow {
  symbol: string;
  timeframe: Timeframe;
  close: number;
  changePct20: number;
  regime: MarketTelemetrySnapshot['regime'];
  biasScore: number;
  rsi14: number | null;
  adx14: number | null;
  atrPct: number | null;
  volumeRatio20: number | null;
  nearestSupport: number | null;
  nearestResistance: number | null;
  setupLabel: string;
}

function roundPrice(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const abs = Math.abs(value);
  if (abs >= 1000) return Math.round(value * 100) / 100;
  if (abs >= 10) return Math.round(value * 100) / 100;
  if (abs >= 1) return Math.round(value * 10000) / 10000;
  return Math.round(value * 100000) / 100000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function detectClusteredLevels(
  bars: OHLCVBar[],
  pivotWindow = 2,
  maxPerSide = 3,
): ClusteredLevel[] {
  if (bars.length < pivotWindow * 2 + 3) return [];
  const lastClose = bars[bars.length - 1].close;
  const recent = bars.slice(-260);
  const ranges = recent.slice(-20).map((b) => Math.max(0, b.high - b.low));
  const avgRange =
    ranges.length > 0 ? ranges.reduce((s, v) => s + v, 0) / ranges.length : lastClose * 0.01;
  const clusterTol = Math.max(avgRange * 0.45, lastClose * 0.0025);

  const pivots: number[] = [];
  for (let i = pivotWindow; i < recent.length - pivotWindow; i++) {
    const cur = recent[i];
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= pivotWindow; k++) {
      if (recent[i - k].high > cur.high || recent[i + k].high >= cur.high) isHigh = false;
      if (recent[i - k].low < cur.low || recent[i + k].low <= cur.low) isLow = false;
    }
    if (isHigh) pivots.push(cur.high);
    if (isLow) pivots.push(cur.low);
  }

  const clusters: Array<{ sum: number; count: number; avg: number }> = [];
  for (const price of pivots) {
    let matched = false;
    for (const c of clusters) {
      if (Math.abs(price - c.avg) <= clusterTol) {
        c.sum += price;
        c.count += 1;
        c.avg = c.sum / c.count;
        matched = true;
        break;
      }
    }
    if (!matched) {
      clusters.push({ sum: price, count: 1, avg: price });
    }
  }

  const supports: ClusteredLevel[] = [];
  const resistances: ClusteredLevel[] = [];
  for (const c of clusters) {
    const kind: 'support' | 'resistance' = c.avg >= lastClose ? 'resistance' : 'support';
    const strength: ClusteredLevel['strength'] =
      c.count >= 4 ? 'major' : c.count >= 2 ? 'moderate' : 'minor';
    const lvl: ClusteredLevel = {
      price: roundPrice(c.avg),
      kind,
      touches: c.count,
      strength,
    };
    if (kind === 'support') supports.push(lvl);
    else resistances.push(lvl);
  }

  supports.sort((a, b) => {
    if (b.touches !== a.touches) return b.touches - a.touches;
    return Math.abs(lastClose - a.price) - Math.abs(lastClose - b.price);
  });
  resistances.sort((a, b) => {
    if (b.touches !== a.touches) return b.touches - a.touches;
    return Math.abs(a.price - lastClose) - Math.abs(b.price - lastClose);
  });

  return [...resistances.slice(0, maxPerSide), ...supports.slice(0, maxPerSide)];
}

export function computeVolumeProfileSummary(
  bars: OHLCVBar[],
  bins = 24,
): { pocPrice: number; vahPrice: number; valPrice: number } | null {
  const window = bars.slice(-200);
  if (window.length < 5) return null;
  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of window) {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
  }
  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) return null;
  const step = (maxP - minP) / bins;
  const buckets = new Array<number>(bins).fill(0);
  let totalVol = 0;

  for (const b of window) {
    const typical = (b.high + b.low + b.close) / 3;
    const idx = Math.max(0, Math.min(bins - 1, Math.floor((typical - minP) / step)));
    const vol = Math.max(1, b.volume || 1);
    buckets[idx] += vol;
    totalVol += vol;
  }

  let pocIdx = 0;
  for (let i = 1; i < bins; i++) {
    if (buckets[i] > buckets[pocIdx]) pocIdx = i;
  }

  // Expand 70% Value Area outward from POC
  let vaVol = buckets[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  const targetVol = totalVol * 0.7;
  while (vaVol < targetVol && (lo > 0 || hi < bins - 1)) {
    const nextLo = lo > 0 ? buckets[lo - 1] : -1;
    const nextHi = hi < bins - 1 ? buckets[hi + 1] : -1;
    if (nextHi >= nextLo && hi < bins - 1) {
      hi += 1;
      vaVol += buckets[hi];
    } else if (lo > 0) {
      lo -= 1;
      vaVol += buckets[lo];
    } else {
      break;
    }
  }

  return {
    pocPrice: roundPrice(minP + (pocIdx + 0.5) * step),
    vahPrice: roundPrice(minP + (hi + 1) * step),
    valPrice: roundPrice(minP + lo * step),
  };
}

export function computeMarketTelemetry(
  symbol: string,
  timeframe: Timeframe,
  bars: OHLCVBar[],
): MarketTelemetrySnapshot {
  const cleanBars = bars.slice(-400);
  const lastIdx = cleanBars.length - 1;
  const last = cleanBars[lastIdx];
  if (!last) {
    return {
      symbol,
      timeframe,
      barCount: 0,
      lastTime: 0,
      open: 0,
      high: 0,
      low: 0,
      close: 0,
      volume: 0,
      changePct20: 0,
      ema9: null,
      ema20: null,
      ema50: null,
      ema200: null,
      rsi14: null,
      adx14: null,
      atr14: null,
      atrPct: null,
      vwap: null,
      bbUpper: null,
      bbLower: null,
      macdHist: null,
      supertrendDir: null,
      volumeRatio20: null,
      regime: 'RANGE_CHOP',
      biasScore: 0,
      supportLevels: [],
      resistanceLevels: [],
      pocPrice: null,
      vahPrice: null,
      valPrice: null,
      swingHigh: null,
      swingLow: null,
    };
  }

  const pickLast = (series: Array<number | null>): number | null => {
    const v = series[lastIdx];
    return v !== null && v !== undefined && Number.isFinite(v) ? roundPrice(v) : null;
  };

  const ema9 = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'ema', period: 9 }));
  const ema20 = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'ema', period: 20 }));
  const ema50 = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'ema', period: 50 }));
  const ema200 = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'ema', period: 200 }));
  const rsiRaw = computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'rsi', period: 14 })[lastIdx];
  const adxRaw = computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'adx', period: 14 })[lastIdx];
  const atrRaw = computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'atr', period: 14 })[lastIdx];
  const vwap = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'vwap' }));
  const bbUpper = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'bb_upper', period: 20, multiplier: 2 }));
  const bbLower = pickLast(computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'bb_lower', period: 20, multiplier: 2 }));
  const macdHistRaw = computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'macd_hist' })[lastIdx];
  const supertrendDir = computeOperandSeries(cleanBars, { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 })[lastIdx] ?? null;

  const rsi14 = rsiRaw !== null && Number.isFinite(rsiRaw) ? round2(rsiRaw) : null;
  const adx14 = adxRaw !== null && Number.isFinite(adxRaw) ? round2(adxRaw) : null;
  const atr14 = atrRaw !== null && Number.isFinite(atrRaw) ? roundPrice(atrRaw) : null;
  const atrPct = atr14 !== null && last.close > 0 ? round2((atr14 / last.close) * 100) : null;
  const macdHist = macdHistRaw !== null && Number.isFinite(macdHistRaw) ? roundPrice(macdHistRaw) : null;

  const prev20 = cleanBars[Math.max(0, lastIdx - 20)];
  const changePct20 =
    prev20 && prev20.close > 0 ? round2(((last.close - prev20.close) / prev20.close) * 100) : 0;

  const volWin = cleanBars.slice(-20);
  const avgVol = volWin.reduce((s, b) => s + (b.volume || 0), 0) / Math.max(1, volWin.length);
  const volumeRatio20 = avgVol > 0 ? round2((last.volume || 0) / avgVol) : null;

  // Deterministic confluence bias score (-100 to +100)
  let score = 0;
  if (ema9 !== null && ema20 !== null) score += ema9 > ema20 ? 18 : -18;
  if (ema20 !== null && ema50 !== null) score += ema20 > ema50 ? 22 : -22;
  if (ema50 !== null) score += last.close > ema50 ? 15 : -15;
  if (vwap !== null) score += last.close > vwap ? 10 : -10;
  if (supertrendDir !== null) score += supertrendDir > 0 ? 15 : -15;
  if (macdHist !== null) score += macdHist > 0 ? 10 : -10;
  if (rsi14 !== null) {
    if (rsi14 >= 55 && rsi14 <= 72) score += 10;
    else if (rsi14 <= 45 && rsi14 >= 28) score -= 10;
    else if (rsi14 > 78) score -= 5; // stretched
    else if (rsi14 < 22) score += 5; // oversold bounce potential
  }
  const biasScore = Math.max(-100, Math.min(100, Math.round(score)));

  let regime: MarketTelemetrySnapshot['regime'] = 'RANGE_CHOP';
  if (adx14 !== null && adx14 >= 22) {
    if (biasScore >= 25) regime = 'STRONG_BULL_TREND';
    else if (biasScore <= -25) regime = 'STRONG_BEAR_TREND';
    else if (ema50 !== null && last.close >= ema50) regime = 'BULL_PULLBACK';
    else regime = 'BEAR_RALLY';
  } else if (biasScore >= 35) {
    regime = 'BULL_PULLBACK';
  } else if (biasScore <= -35) {
    regime = 'BEAR_RALLY';
  }

  const levels = detectClusteredLevels(cleanBars, 2, 3);
  const supportLevels = levels.filter((l) => l.kind === 'support');
  const resistanceLevels = levels.filter((l) => l.kind === 'resistance');
  const vp = computeVolumeProfileSummary(cleanBars, 24);

  const swingWin = cleanBars.slice(-90);
  let swingHighBar = swingWin[0];
  let swingLowBar = swingWin[0];
  for (const b of swingWin) {
    if (b.high > swingHighBar.high) swingHighBar = b;
    if (b.low < swingLowBar.low) swingLowBar = b;
  }

  return {
    symbol: symbol.toUpperCase(),
    timeframe,
    barCount: cleanBars.length,
    lastTime: last.time,
    open: roundPrice(last.open),
    high: roundPrice(last.high),
    low: roundPrice(last.low),
    close: roundPrice(last.close),
    volume: Math.round(last.volume || 0),
    changePct20,
    ema9,
    ema20,
    ema50,
    ema200,
    rsi14,
    adx14,
    atr14,
    atrPct,
    vwap,
    bbUpper,
    bbLower,
    macdHist,
    supertrendDir,
    volumeRatio20,
    regime,
    biasScore,
    supportLevels,
    resistanceLevels,
    pocPrice: vp?.pocPrice ?? null,
    vahPrice: vp?.vahPrice ?? null,
    valPrice: vp?.valPrice ?? null,
    swingHigh: swingHighBar ? { time: swingHighBar.time, price: roundPrice(swingHighBar.high) } : null,
    swingLow: swingLowBar ? { time: swingLowBar.time, price: roundPrice(swingLowBar.low) } : null,
  };
}

export function computeTradePlanSizing(params: {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  target: number;
  accountSize?: number;
  riskPct?: number;
}): TradePlanSizing {
  const accountSize = Math.max(100, Number(params.accountSize) || 100_000);
  const riskPct = Math.max(0.1, Math.min(25, Number(params.riskPct) || 1));
  const entry = Math.max(0.00001, Number(params.entry));

  // Clamp stop & target to the valid side of entry so sizing never divides by 0 or inverts
  const minDelta = Math.max(entry * 0.002, 0.0001);
  let stop = Number(params.stop);
  let target = Number(params.target);

  if (params.side === 'long') {
    if (!Number.isFinite(stop) || stop >= entry) stop = entry - minDelta * 5;
    if (!Number.isFinite(target) || target <= entry) target = entry + (entry - stop) * 2;
  } else {
    if (!Number.isFinite(stop) || stop <= entry) stop = entry + minDelta * 5;
    if (!Number.isFinite(target) || target >= entry) target = entry - (stop - entry) * 2;
  }

  const riskPerUnit = Math.max(1e-8, Math.abs(entry - stop));
  const rewardPerUnit = Math.max(1e-8, Math.abs(target - entry));
  const riskRewardRatio = round2(rewardPerUnit / riskPerUnit);
  const riskAmountUsd = round2(accountSize * (riskPct / 100));
  const positionQty = Math.max(0.0001, Math.round((riskAmountUsd / riskPerUnit) * 10000) / 10000);
  const notionalUsd = round2(positionQty * entry);

  return {
    side: params.side,
    entry: roundPrice(entry),
    stop: roundPrice(stop),
    target: roundPrice(target),
    riskPerUnit: roundPrice(riskPerUnit),
    rewardPerUnit: roundPrice(rewardPerUnit),
    riskRewardRatio,
    riskAmountUsd,
    positionQty,
    notionalUsd,
    stopDistancePct: round2((riskPerUnit / entry) * 100),
    targetDistancePct: round2((rewardPerUnit / entry) * 100),
  };
}

export function buildWatchlistScanRow(telemetry: MarketTelemetrySnapshot): WatchlistScanRow {
  const nearestSupport = telemetry.supportLevels[0]?.price ?? null;
  const nearestResistance = telemetry.resistanceLevels[0]?.price ?? null;
  let setupLabel = 'Neutral Consolidation';
  if (telemetry.regime === 'STRONG_BULL_TREND' && (telemetry.rsi14 ?? 50) < 72) {
    setupLabel = 'Bullish Trend Continuation';
  } else if (telemetry.regime === 'STRONG_BEAR_TREND' && (telemetry.rsi14 ?? 50) > 28) {
    setupLabel = 'Bearish Trend Continuation';
  } else if (telemetry.regime === 'BULL_PULLBACK' && (telemetry.rsi14 ?? 50) <= 52) {
    setupLabel = 'Pullback to Support';
  } else if (telemetry.regime === 'BEAR_RALLY' && (telemetry.rsi14 ?? 50) >= 48) {
    setupLabel = 'Rally into Resistance';
  } else if ((telemetry.rsi14 ?? 50) <= 32) {
    setupLabel = 'Oversold Mean-Reversion';
  } else if ((telemetry.rsi14 ?? 50) >= 68) {
    setupLabel = 'Overbought Extension';
  }

  return {
    symbol: telemetry.symbol,
    timeframe: telemetry.timeframe,
    close: telemetry.close,
    changePct20: telemetry.changePct20,
    regime: telemetry.regime,
    biasScore: telemetry.biasScore,
    rsi14: telemetry.rsi14,
    adx14: telemetry.adx14,
    atrPct: telemetry.atrPct,
    volumeRatio20: telemetry.volumeRatio20,
    nearestSupport,
    nearestResistance,
    setupLabel,
  };
}
