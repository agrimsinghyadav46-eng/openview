import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OHLCVBar } from '../../shared/types';
import {
  calcADX,
  calcATR,
  calcBollingerBands,
  calcEMA,
  calcMACD,
  calcOBV,
  calcRSI,
  calcSMA,
  calcStochastic,
  calcSupertrend,
  calcVolume,
  calcVWAP,
  INDICATOR_CATALOG,
} from './indicators';

const T0 = 1_700_000_000;

function bar(i: number, close: number, extra: Partial<OHLCVBar> = {}): OHLCVBar {
  return {
    time: T0 + i * 60,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 10,
    ...extra,
  };
}

const fromCloses = (closes: number[]): OHLCVBar[] => closes.map((c, i) => bar(i, c));
const values = (pts: Array<{ value: number }>): number[] => pts.map((p) => p.value);

function approx(actual: number[], expected: number[], eps = 1e-9): void {
  assert.equal(actual.length, expected.length, `length ${actual.length} != ${expected.length}`);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < eps, `[${i}] ${v} != ${expected[i]}`));
}

/** Deterministic wiggly series for append/no-drift checks. */
const wave = Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i / 3) * 5 + i * 0.2);

describe('known outputs', () => {
  it('SMA', () => {
    approx(values(calcSMA(fromCloses([1, 2, 3, 4, 5]), 3)), [2, 3, 4]);
  });

  it('EMA seeds with SMA then smooths', () => {
    approx(values(calcEMA(fromCloses([1, 2, 3, 4, 5]), 3)), [2, 3, 4]);
  });

  it('Bollinger uses population standard deviation', () => {
    const bb = calcBollingerBands(fromCloses([1, 2, 3]), 3, 2);
    const sd = Math.sqrt(2 / 3);
    approx(values(bb.middle), [2]);
    approx(values(bb.upper), [2 + 2 * sd]);
    approx(values(bb.lower), [2 - 2 * sd]);
  });

  it('RSI uses Wilder smoothing', () => {
    approx(values(calcRSI(fromCloses([1, 2, 3, 2]), 2)), [100, 50]);
  });

  it('ATR uses Wilder smoothing of true range', () => {
    approx(values(calcATR(fromCloses([10, 10, 10, 10]), 2)), [2, 2]);
    const bars = [bar(0, 10), bar(1, 10), bar(2, 10, { high: 15, low: 10 })];
    // TR[1]=2, TR[2]=max(5,5,0)=5 -> seed (2+5)/2
    approx(values(calcATR(bars, 2)), [3.5]);
  });

  it('MACD line, signal and histogram', () => {
    const m = calcMACD(fromCloses([1, 2, 3, 4, 5, 6]), 2, 3, 2);
    approx(values(m.macd), [0.5, 0.5, 0.5, 0.5]);
    approx(values(m.signal), [0.5, 0.5, 0.5]);
    approx(values(m.histogram), [0, 0, 0]);
  });

  it('VWAP weights typical price by volume', () => {
    const bars = [bar(0, 10, { volume: 1 }), bar(1, 20, { volume: 3 })];
    approx(values(calcVWAP(bars)), [10, 17.5]);
  });

  it('VWAP keeps fractional volume (crypto) instead of rounding it up to 1', () => {
    const bars = [bar(0, 10, { volume: 0.1 }), bar(1, 20, { volume: 0.3 })];
    approx(values(calcVWAP(bars)), [10, 17.5]);
  });

  it('OBV adds volume on up closes and subtracts on down closes', () => {
    approx(values(calcOBV(fromCloses([1, 2, 2, 1]))), [0, 10, 10, 0]);
  });

  it('Volume colors by candle direction', () => {
    const v = calcVolume([bar(0, 10, { open: 9 }), bar(1, 8, { open: 10 })]);
    approx(values(v), [10, 10]);
    assert.notEqual(v[0].color, v[1].color);
  });

  it('Stochastic is 50 on flat range and ADX is 0 without direction', () => {
    const flat = Array.from({ length: 40 }, (_, i) => bar(i, 10, { high: 10, low: 10 }));
    const st = calcStochastic(flat, 5);
    assert.ok(st.k.length > 0 && values(st.k).every((v) => v === 50));
    assert.ok(values(calcADX(flat, 5)).every((v) => v === 0));
  });

  it('Supertrend trails below price in an uptrend', () => {
    const bars = fromCloses(Array.from({ length: 30 }, (_, i) => 100 + i));
    const st = calcSupertrend(bars, 5, 2);
    assert.ok(st.length > 0);
    st.forEach((p, i) => {
      const b = bars.find((x) => x.time === p.time);
      assert.ok(b && p.value < b.close, `point ${i}`);
    });
  });
});

describe('edge cases', () => {
  const short = fromCloses([1, 2, 3]);

  it('returns nothing with fewer bars than the period', () => {
    assert.deepEqual(calcSMA(short, 5), []);
    assert.deepEqual(calcEMA(short, 5), []);
    assert.deepEqual(calcRSI(short, 14), []);
    assert.deepEqual(calcATR(short, 14), []);
    assert.deepEqual(calcBollingerBands(short, 20).middle, []);
    assert.deepEqual(calcMACD(short).macd, []);
    assert.deepEqual(calcADX(short, 14), []);
    assert.deepEqual(calcStochastic(short, 14).k, []);
    assert.deepEqual(calcSupertrend(short, 10), []);
    assert.deepEqual(calcVWAP([]), []);
    assert.deepEqual(calcOBV([]), []);
  });

  it('flat prices give RSI 50 and zero-width Bollinger bands', () => {
    const flat = fromCloses(new Array(30).fill(50));
    assert.ok(values(calcRSI(flat, 14)).every((v) => v === 50));
    const bb = calcBollingerBands(flat, 20, 2);
    approx(values(bb.upper), values(bb.lower));
    assert.ok(values(bb.middle).every((v) => v === 50));
  });

  it('VWAP falls back to the running typical price when volume is zero', () => {
    const bars = [bar(0, 10, { volume: 0 }), bar(1, 20, { volume: 0 })];
    approx(values(calcVWAP(bars)), [10, 15]);
  });

  it('time gaps do not change values (series are index based)', () => {
    const a = fromCloses([1, 2, 3, 4, 5]);
    const b = a.map((x, i) => ({ ...x, time: x.time + (i >= 2 ? 3600 : 0) }));
    approx(values(calcSMA(a, 3)), values(calcSMA(b, 3)));
    approx(values(calcRSI(a, 2)), values(calcRSI(b, 2)));
  });

  it('every output point carries the time of the bar it belongs to', () => {
    const bars = fromCloses(wave);
    const times = new Set(bars.map((b) => b.time));
    for (const p of [
      ...calcSMA(bars, 10),
      ...calcEMA(bars, 10),
      ...calcRSI(bars, 14),
      ...calcATR(bars, 14),
      ...calcMACD(bars).signal,
      ...calcBollingerBands(bars).upper,
    ]) {
      assert.ok(times.has(p.time));
    }
  });
});

describe('one new bar appended', () => {
  const base = fromCloses(wave);
  const next = [...base, bar(base.length, 103.5)];

  const cases: Array<[string, (b: OHLCVBar[]) => Array<{ time: number; value: number }>]> = [
    ['sma', (b) => calcSMA(b, 20)],
    ['ema', (b) => calcEMA(b, 20)],
    ['bb', (b) => calcBollingerBands(b, 20, 2).upper],
    ['vwap', (b) => calcVWAP(b)],
    ['rsi', (b) => calcRSI(b, 14)],
    ['macd', (b) => calcMACD(b, 12, 26, 9).macd],
    ['macd signal', (b) => calcMACD(b, 12, 26, 9).signal],
    ['atr', (b) => calcATR(b, 14)],
    ['supertrend', (b) => calcSupertrend(b, 10, 3)],
    ['stoch k', (b) => calcStochastic(b, 14).k],
    ['stoch d', (b) => calcStochastic(b, 14).d],
    ['adx', (b) => calcADX(b, 14)],
    ['obv', (b) => calcOBV(b)],
  ];

  for (const [name, fn] of cases) {
    it(`${name}: adds one point and leaves earlier points unchanged`, () => {
      const before = fn(base);
      const after = fn(next);
      assert.equal(after.length, before.length + 1);
      before.forEach((p, i) => {
        assert.equal(after[i].time, p.time);
        assert.ok(Math.abs(after[i].value - p.value) < 1e-9, `${name}[${i}] drifted`);
      });
      assert.equal(after[after.length - 1].time, next[next.length - 1].time);
      const times = after.map((p) => p.time);
      assert.equal(new Set(times).size, times.length, 'duplicate times');
    });
  }
});

describe('catalog', () => {
  it('puts price-scale indicators on the main pane and the rest on sub panes', () => {
    const pane = (id: string) => INDICATOR_CATALOG.find((c) => c.id === id)?.pane;
    for (const id of ['sma', 'ema', 'bb', 'vwap', 'supertrend']) assert.equal(pane(id), 'main');
    for (const id of ['rsi', 'macd', 'stoch', 'adx', 'atr', 'obv', 'volume']) assert.equal(pane(id), 'sub');
  });
});
